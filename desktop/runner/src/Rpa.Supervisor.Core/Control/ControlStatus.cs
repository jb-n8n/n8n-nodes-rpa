using System.Globalization;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// The connection to RPA Control in words, as rpa status shows it after "Connection to RPA Control: " (the RPA
/// Supervisor keeps the last one in its state file: SessionManager.RecordControl). Each says whether the supervisor is
/// connected now and, when it is not, since when and the last reason, which is the reason of the supervisor's log. The
/// time is UTC.
/// </summary>
public static class ControlStatus
{
    /// <summary>The connector started and has not been welcomed yet.</summary>
    public static string Connecting(DateTimeOffset at) =>
        $"not connected yet: the RPA Supervisor started to connect at {Time(at)}";

    /// <summary>The connection settings or the machine key could not be read, and are read again (ConnectorStart).</summary>
    public static string NotRead(string why, DateTimeOffset at) =>
        $"not connected: at {Time(at)} the RPA Supervisor could not read its connection settings or machine key: {why.TrimEnd('.')}. It reads them again";

    /// <summary>RPA Control welcomed the machine.</summary>
    public static string Connected(ConnectorWelcome welcome, DateTimeOffset at) =>
        $"connected as {welcome.Name} in pool {welcome.Pool}, since {Time(at)}";

    /// <summary>A connection ended, or never came about, and the connector waits to try again.</summary>
    public static string Waiting(ConnectorRetry retry, DateTimeOffset at) => retry.Action switch
    {
        ControlReconnect.Pending => $"not connected: at {Time(at)} RPA Control did not take this machine: {retry.Reason.TrimEnd('.')}. It tries again",
        ControlReconnect.Parked => $"not connected: at {Time(at)} RPA Control said this machine is revoked or its name released ({retry.Reason.TrimEnd('.')}). It asks again later; the supervisor's log says more",
        _ => $"not connected: at {Time(at)} the connection ended: {retry.Reason.TrimEnd('.')}. It connects again",
    };

    /// <summary>The connector stopped for a cause the supervisor's log names; only a restart of the service starts it
    /// again.</summary>
    public static string Stopped(string what, DateTimeOffset at) =>
        $"not connected: at {Time(at)} the connection to RPA Control stopped ({what}). Restart the RPA Supervisor: Restart-Service 'RPA Supervisor'";

    private static string Time(DateTimeOffset at) => at.UtcDateTime.ToString("yyyy-MM-dd HH:mm:ss 'UTC'", CultureInfo.InvariantCulture);
}
