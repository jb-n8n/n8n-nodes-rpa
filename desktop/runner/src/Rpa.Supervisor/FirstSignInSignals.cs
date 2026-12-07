using System.Security.AccessControl;
using System.Security.Principal;
using Rpa.Supervisor.Core;

namespace Rpa.Supervisor;

/// <summary>
/// How RpaSupervisor.exe sign-in (the installer's first sign-in) reaches the running service: the three events of
/// FirstSignInEvents, named in the machine-wide namespace (Global\RPA Supervisor ...), local to the machine (nothing
/// listens on the network). The service makes them (Serve) owned by SYSTEM, with a protected access list that gives
/// SYSTEM full control and Administrators only waiting, setting and reading the owner and the access list; nobody else,
/// the bot user included, may open them, so only an administrator (in an elevated window) or SYSTEM can ask for a
/// sign-in or see its answer. The service and the command use the events only when SYSTEM owns each and its access list
/// is exactly that one (Trusted): an event of that name that anyone else made, or whose access list was changed, is
/// refused. The service then makes no first sign-in (it logs why) and serves the runs as before, and the command exits
/// with NoService.
/// </summary>
internal sealed class FirstSignInSignals : IDisposable
{
    private const string Prefix = @"Global\RPA Supervisor ";
    private static readonly string[] Names = [Prefix + "sign in", Prefix + "signed in", Prefix + "sign-in failed"];
    private static readonly SecurityIdentifier LocalSystem = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly SecurityIdentifier Administrators = new(WellKnownSidType.BuiltinAdministratorsSid, null);

    // What an administrator may do with them: wait, set and reset, and read the owner and the access list to check them.
    private const EventWaitHandleRights AdministratorRights =
        EventWaitHandleRights.Synchronize | EventWaitHandleRights.Modify | EventWaitHandleRights.ReadPermissions;

    private readonly CancellationTokenSource? _stop;
    private readonly Task? _listener;

    private FirstSignInSignals(FirstSignInEvents events, CancellationTokenSource? stop, Task? listener)
    {
        Events = events;
        _stop = stop;
        _listener = listener;
    }

    public FirstSignInEvents Events { get; }

    /// <summary>The service's side: makes the events and answers their asks with ensure (FirstSignIn.Listen) until
    /// Dispose. Null when they cannot be made or one of that name is not trusted (logged).</summary>
    public static FirstSignInSignals? Serve(Func<CancellationToken, Task> ensure, ISupervisorLog log)
    {
        var security = new EventWaitHandleSecurity();
        security.SetOwner(LocalSystem);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new EventWaitHandleAccessRule(LocalSystem, EventWaitHandleRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new EventWaitHandleAccessRule(Administrators, AdministratorRights, AccessControlType.Allow));
        var made = new List<EventWaitHandle>();
        try
        {
            foreach (var name in Names)
            {
                var handle = EventWaitHandleAcl.Create(false, EventResetMode.AutoReset, name, out var createdNew, security);
                made.Add(handle);
                if (createdNew) continue;
                // One that is there already is this service's own from its earlier run (a sign-in command still holds it)
                // only when SYSTEM owns it with exactly this access list; what it said then is over.
                if (!Trusted(handle)) throw new InvalidDataException($"{name} is there already, and SYSTEM does not own it with the RPA Supervisor's access list");
                handle.Reset();
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or WaitHandleCannotBeOpenedException or InvalidDataException or InvalidOperationException)
        {
            foreach (var handle in made) handle.Dispose();
            log.Failure(null, $"The installer's first sign-in (RpaSupervisor.exe sign-in) cannot reach this service: its signals could not be made: {e.Message.TrimEnd('.')}. Runs are not affected.");
            return null;
        }
        var events = new FirstSignInEvents(made[0], made[1], made[2]);
        var stop = new CancellationTokenSource();
        var listener = Task.Factory.StartNew(() => FirstSignIn.Listen(events, ensure, log, stop.Token), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        return new FirstSignInSignals(events, stop, listener);
    }

    /// <summary>The command's side: opens the service's events. Throws WaitHandleCannotBeOpenedException when they are
    /// not there (the service does not run in unattended mode, or could not make them), UnauthorizedAccessException when
    /// this account may not open them (not an administrator, or not elevated), InvalidDataException when one is not
    /// trusted.</summary>
    public static FirstSignInSignals Open()
    {
        var opened = new List<EventWaitHandle>();
        try
        {
            foreach (var name in Names)
            {
                var handle = EventWaitHandleAcl.OpenExisting(name, AdministratorRights);
                opened.Add(handle);
                if (!Trusted(handle)) throw new InvalidDataException($"{name} is not the RPA Supervisor's: SYSTEM does not own it with the RPA Supervisor's access list");
            }
        }
        catch
        {
            foreach (var handle in opened) handle.Dispose();
            throw;
        }
        return new FirstSignInSignals(new FirstSignInEvents(opened[0], opened[1], opened[2]), null, null);
    }

    // SYSTEM owns it, its access list inherits nothing, and it allows SYSTEM, and Administrators at most
    // AdministratorRights, and nobody else anything.
    private static bool Trusted(EventWaitHandle handle)
    {
        var security = handle.GetAccessControl();
        if (security.GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier owner || !owner.IsWellKnown(WellKnownSidType.LocalSystemSid)) return false;
        if (!security.AreAccessRulesProtected) return false;
        var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
        if (rules.Count == 0) return false;
        foreach (EventWaitHandleAccessRule rule in rules)
        {
            if (rule.AccessControlType != AccessControlType.Allow || rule.IdentityReference is not SecurityIdentifier who) return false;
            if (who.IsWellKnown(WellKnownSidType.LocalSystemSid)) continue;
            if (who.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) && (rule.EventWaitHandleRights & ~AdministratorRights) == 0) continue;
            return false;
        }
        return true;
    }

    /// <summary>Stops taking asks (the service's side), then closes the events.</summary>
    public void Dispose()
    {
        _stop?.Cancel();
        try
        {
            _listener?.Wait(TimeSpan.FromSeconds(5));
        }
        catch (AggregateException)
        {
            // The listener failed; the events are closed all the same.
        }
        Events.Request.Dispose();
        Events.SignedIn.Dispose();
        Events.Failed.Dispose();
        _stop?.Dispose();
    }
}
