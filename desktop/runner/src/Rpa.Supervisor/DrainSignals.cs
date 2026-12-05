using System.Security.AccessControl;
using System.Security.Principal;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// How RpaSupervisor.exe drain reaches the running service: the four events of DrainEvents, named in the machine-wide
/// namespace (Global\RPA Supervisor ...), local to the machine (nothing listens on the network). The service makes them
/// (Serve) owned by SYSTEM, with an access list that gives SYSTEM full control and Administrators only waiting, setting
/// and reading the owner; nobody else may open them, so only an administrator (in an elevated window) or SYSTEM can
/// start, cancel or watch a drain. The service and the command use an event only when SYSTEM owns it, which only SYSTEM
/// and administrators can make so: an event of that name that someone else made is refused, and the machine then cannot be
/// drained (the service logs why, and the command exits 1) but serves as before. The service's custom control codes
/// are not used: Windows gives interactive users the right to send those to a service by default.
/// </summary>
internal sealed class DrainSignals : IDisposable
{
    private const string Prefix = @"Global\RPA Supervisor ";
    private static readonly string[] Names = [Prefix + "drain", Prefix + "drain cancel", Prefix + "draining", Prefix + "drained"];
    private static readonly SecurityIdentifier LocalSystem = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly SecurityIdentifier Administrators = new(WellKnownSidType.BuiltinAdministratorsSid, null);

    // What an administrator may do with them: wait, set, and read the owner to check it.
    private const EventWaitHandleRights AdministratorRights =
        EventWaitHandleRights.Synchronize | EventWaitHandleRights.Modify | EventWaitHandleRights.ReadPermissions;

    private readonly MachineDrain? _drain;
    private readonly CancellationTokenSource? _stop;
    private readonly Task? _listener;

    private DrainSignals(DrainEvents events, MachineDrain? drain, CancellationTokenSource? stop, Task? listener)
    {
        Events = events;
        _drain = drain;
        _stop = stop;
        _listener = listener;
    }

    public DrainEvents Events { get; }

    /// <summary>The service's side: makes the events and takes their asks for channels (MachineDrain) until Dispose.
    /// Null when they cannot be made (logged): the machine then serves as before and cannot be drained.</summary>
    public static DrainSignals? Serve(DataChannels channels, ISupervisorLog log)
    {
        var security = new EventWaitHandleSecurity();
        security.SetOwner(LocalSystem);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new EventWaitHandleAccessRule(LocalSystem, EventWaitHandleRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new EventWaitHandleAccessRule(Administrators, AdministratorRights, AccessControlType.Allow));
        var made = new List<EventWaitHandle>();
        try
        {
            for (var i = 0; i < Names.Length; i++)
            {
                var handle = EventWaitHandleAcl.Create(false, i < 2 ? EventResetMode.AutoReset : EventResetMode.ManualReset, Names[i], out var createdNew, security);
                made.Add(handle);
                // One that is there already was made by this service's earlier run (a drain command still holds it), when
                // SYSTEM owns it; MachineDrain resets it.
                if (!createdNew && !OwnedBySystem(handle)) throw new InvalidDataException($"{Names[i]} is there already and SYSTEM does not own it");
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or WaitHandleCannotBeOpenedException or InvalidDataException or InvalidOperationException)
        {
            foreach (var handle in made) handle.Dispose();
            log.Failure(null, $"This machine cannot be drained (RpaSupervisor.exe drain): its drain signals could not be made: {e.Message.TrimEnd('.')}.");
            return null;
        }
        var events = new DrainEvents(made[0], made[1], made[2], made[3]);
        var drain = new MachineDrain(channels, events, log);
        var stop = new CancellationTokenSource();
        var listener = Task.Factory.StartNew(() => drain.Listen(stop.Token), CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        return new DrainSignals(events, drain, stop, listener);
    }

    /// <summary>The command's side: opens the service's events. Throws WaitHandleCannotBeOpenedException when they are
    /// not there (the service does not run, or takes no runs from RPA Control), UnauthorizedAccessException when this
    /// account may not open them (not an administrator, or not elevated), InvalidDataException when SYSTEM does not own
    /// one.</summary>
    public static DrainSignals Open()
    {
        var opened = new List<EventWaitHandle>();
        try
        {
            foreach (var name in Names)
            {
                var handle = EventWaitHandleAcl.OpenExisting(name, AdministratorRights);
                opened.Add(handle);
                if (!OwnedBySystem(handle)) throw new InvalidDataException($"{name} is not the RPA Supervisor's: SYSTEM does not own it");
            }
        }
        catch
        {
            foreach (var handle in opened) handle.Dispose();
            throw;
        }
        return new DrainSignals(new DrainEvents(opened[0], opened[1], opened[2], opened[3]), null, null, null);
    }

    private static bool OwnedBySystem(EventWaitHandle handle) =>
        handle.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) is SecurityIdentifier owner && owner.IsWellKnown(WellKnownSidType.LocalSystemSid);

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
        _drain?.Dispose();
        Events.DrainRequest.Dispose();
        Events.CancelRequest.Dispose();
        Events.Draining.Dispose();
        Events.Drained.Dispose();
        _stop?.Dispose();
    }
}
