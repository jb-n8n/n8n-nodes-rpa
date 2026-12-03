namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// What the connector starts with (the RPA Supervisor's connection.json and the machine key it names) is read until a
/// read succeeds: a read that fails is logged with what is wrong and tried again after the connector's own backoff
/// (Backoff for a retry: a random wait up to 1 s, doubling up to 60 s), so a file an antivirus scan holds for a moment or
/// a key store that is not ready yet at boot needs no restart of the service.
/// </summary>
public static class ConnectorStart
{
    /// <param name="read">Reads what the connector needs; throws when it cannot.</param>
    /// <param name="problem">For an exception of read: what is wrong, in a sentence without the file's text, when it is
    /// tried again; null when it is not, and then it is thrown on.</param>
    /// <param name="random">A number from 0 up to (not including) 1, for the backoff's jitter.</param>
    public static async Task<T> ReadAsync<T>(Func<T> read, Func<Exception, string?> problem, ISupervisorLog log, TimeProvider time,
        Func<double> random, CancellationToken ct)
    {
        var backoff = new Backoff(random, time);
        var failed = false;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            string why;
            try
            {
                var value = read();
                if (failed) log.Info("The RPA Supervisor read its connection settings and machine key: it connects to RPA Control.");
                return value;
            }
            catch (Exception e) when (problem(e) is { } p)
            {
                why = p.TrimEnd('.');
            }
            failed = true;
            var delay = backoff.Next(ControlReconnect.Retry, null);
            log.Failure(null, $"The RPA Supervisor does not connect to RPA Control yet: {why}. It reads again in {delay.TotalMilliseconds:0} ms.");
            await Task.Delay(delay, time, ct);
        }
    }
}
