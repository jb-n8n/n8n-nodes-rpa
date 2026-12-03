namespace Rpa.Supervisor.Core;

public enum SessionState { Active, Disconnected, Other }

/// <summary>A Windows session of a user: User is the user's name, Domain the domain Windows lists it with (for a local
/// user, the machine's name). Windows reuses session ids, so a session is told apart by its id and its logon time
/// together.</summary>
public sealed record SessionInfo(uint Id, string User, SessionState State, DateTimeOffset LogonTime, string Domain = "")
{
    /// <summary>The account as Windows lists it: DOMAIN\name, or MACHINE\name for a local user.</summary>
    public string Account => Domain.Length == 0 ? User : $"{Domain}\\{User}";

    /// <summary>Whether the session's user has the name of user (a local user's name, or DOMAIN\name), whatever its
    /// domain.</summary>
    public bool HasName(string user) => string.Equals(User, InstallFile.Account(user).Name, StringComparison.OrdinalIgnoreCase);

    /// <summary>Whether the session is user's own: the same name and the same domain, a local user's domain being
    /// machineName. Another account of the same name (a local bot and CORP\bot) is not.</summary>
    public bool IsOf(string user, string machineName)
    {
        var (domain, _) = InstallFile.Account(user);
        if (domain == InstallFile.LocalDomain) domain = machineName;
        return HasName(user) && string.Equals(Domain, domain, StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>The sessions on this machine (Windows: WTSEnumerateSessions and WTSLogoffSession).</summary>
public interface ISessions
{
    /// <summary>Every session of the user's account (SessionInfo.IsOf), in any state: the sessions the supervisor may
    /// take as its own.</summary>
    IReadOnlyList<SessionInfo> ForUser(string user);

    /// <summary>Every session of a user of that name (SessionInfo.HasName), of this machine or of any domain, in any
    /// state: what makes the supervisor refuse.</summary>
    IReadOnlyList<SessionInfo> WithName(string user);

    /// <summary>Signs the session out and returns when it is gone.</summary>
    Task SignOutAsync(uint sessionId, CancellationToken ct);
}

/// <summary>The machine's Remote Desktop service (Windows: TermService) and its port. While the service is stopped any
/// user may listen on the port, and such a listener stays after the service starts again; a sign-in would go to it. So
/// no sign-in is tried until the service runs and every listener on the port is the service's.</summary>
public interface IRemoteDesktopService
{
    /// <summary>Null when the service runs and owns every listener on its port; otherwise why not (RemoteDesktopPort).</summary>
    string? Problem();
}

/// <summary>Signs the bot user in over a Remote Desktop connection from the machine to itself. The implementation
/// reads the password itself; it never passes through the supervisor's logic.</summary>
public interface IRdpHost
{
    // Signs the user in. Returns when the session is Active; throws SessionException otherwise.
    Task<IRdpConnection> ConnectAsync(string user, CancellationToken ct);
}

/// <summary>A Remote Desktop connection that holds a session. Closed completes when the connection ends for any
/// reason; disposing it ends the connection.</summary>
public interface IRdpConnection : IAsyncDisposable
{
    uint SessionId { get; }
    Task Closed { get; }
}

/// <summary>Why a sign-in failed. Timeout and HostExited are tried again; WrongPassword and PasswordExpired stop every
/// sign-in until the service restarts; the others fail the connection and the next connection tries again. Refused: the
/// Remote Desktop client refused the sign-in for a reason that is not known to concern the password.</summary>
public enum SessionFailure { UserSignedIn, WrongPassword, PasswordExpired, NotAllowed, Timeout, HostExited, NoPassword, Refused }

public sealed class SessionException(SessionFailure reason, string message) : Exception(message)
{
    public SessionFailure Reason => reason;
}
