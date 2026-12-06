namespace Rpa.Supervisor.Core.Control;

/// <summary>What a change of route did: Changed when connection.json was written, and the lines that say what changed or
/// why nothing did. No line holds a credential or a PAC URL's query.</summary>
public sealed record RouteChangeResult(bool Changed, IReadOnlyList<string> Lines);

/// <summary>
/// rpa set-route: how an enrolled machine reaches RPA Control (its proxy, the proxy's user name and password, and the CA
/// pinned for RPA Control's certificate) changes without an enrollment. These settings are the machine's own, in
/// connection.json: RPA Control knows nothing of them, and the machine's identity (its URL, machine id and key) does not
/// change, so no token, signature or key is used. The proxy is the one given now (none when none is given: a route that
/// then cannot reach RPA Control fails the check). A pinned CA is never left out: on a machine that pins one, the CA to
/// pin must be given again (the same keeps the pin, another replaces it), and set-route never stops pinning (PinRefusal),
/// so a pin is not lost to a forgotten parameter where the trusted roots would let the check pass. The new route is
/// checked first (GET /healthz through it without a credential, ControlReach, as the installer checks before its
/// first step: RPA Control's refusal says it answers); when RPA Control does not answer by it, nothing is written. Then connection.json is written once, with
/// only the route fields changed and the proxy's credentials protected as enrollment protects them.
/// </summary>
public static class RouteChange
{
    /// <summary>The settings with the route replaced whole by route's: the same URL, machine id and key name; the proxy
    /// and the CA from route, and the proxy's credentials protected by protect (DPAPI on Windows), or none.</summary>
    public static ConnectionSettings Replace(ConnectionSettings current, ControlTransport route, Func<byte[], string> protect)
    {
        var credential = route.Proxy.Credential is { } c ? protect(c.ToBytes()) : null;
        return current with { Ca = route.Ca?.Pem, Proxy = route.Proxy.Install?.Stored, ProxyCredential = credential };
    }

    /// <summary>The refusal when the machine pins a CA and caGiven is false, else null: set-route does not stop pinning.
    /// Asked before anything else is read or checked.</summary>
    public static string? PinRefusal(ConnectionSettings current, bool caGiven) =>
        current.Ca is null || caGiven ? null
            : $"This machine pins RPA Control's CA (SHA-256 {PinnedCa.Parse(current.Ca).Fingerprints}): give -ControlCa with the CA to pin (the same file keeps the pin, another file replaces it). " +
              "rpa set-route does not stop pinning; to stop it, release the machine's name on RPA Control's side (control release <name>) and enroll it again without -ControlCa. Nothing was changed.";

    /// <summary>Refuses a route without a CA on a machine that pins one (PinRefusal) before anything; then checks route
    /// with reach (null when RPA Control answered by it, else why not), and only when it answered
    /// writes the settings Replace makes with write (the whole text of connection.json, once). Exceptions of write go to
    /// the caller.</summary>
    public static async Task<RouteChangeResult> ApplyAsync(ConnectionSettings current, ControlTransport route,
        Func<ControlTransport, CancellationToken, Task<string?>> reach, Func<byte[], string> protect, Action<string> write, CancellationToken ct)
    {
        if (PinRefusal(current, route.Ca is not null) is { } pinned) return new RouteChangeResult(false, [pinned]);
        var audience = ControlSignatures.AudienceOf(current.Url);
        if (await reach(route, ct) is { } problem)
            return new RouteChangeResult(false, [
                $"RPA Control at {audience} could not be reached by the route given: {problem.TrimEnd('.')}.",
                "Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.",
            ]);
        var next = Replace(current, route, protect);
        write(ConnectionFile.Write(next));
        return new RouteChangeResult(true, Describe(current, next));
    }

    /// <summary>What changed from before to after, one line for the proxy, one for its credentials (when either has
    /// one), one for the certificate rule, and that the machine stays the same machine.</summary>
    public static IReadOnlyList<string> Describe(ConnectionSettings before, ConnectionSettings after)
    {
        var lines = new List<string>();
        var (proxyWas, proxyNow) = (Shown(before.Proxy), Shown(after.Proxy));
        lines.Add((proxyWas, proxyNow) switch
        {
            (null, null) => "Proxy: none given, as before (the machine's WinHTTP proxy settings decide, else the connection goes directly).",
            (null, _) => $"Proxy: {proxyNow} (none was given before).",
            (_, null) => $"Proxy: none given any more (it was {proxyWas}): the machine's WinHTTP proxy settings decide, else the connection goes directly.",
            _ when before.Proxy == after.Proxy => $"Proxy: {proxyNow}, as before.",
            _ => $"Proxy: {proxyNow} (it was {proxyWas}).",
        });
        if (after.ProxyCredential is not null)
            lines.Add("The proxy's user name and password: the ones given now, kept protected for this machine (DPAPI).");
        else if (before.ProxyCredential is not null)
            lines.Add("The proxy's user name and password: none any more; the ones kept before are removed.");
        var (caWas, caNow) = (Fingerprints(before.Ca), Fingerprints(after.Ca));
        lines.Add((caWas, caNow) switch
        {
            (null, null) => "RPA Control's certificate: checked against the Windows trust store, as before.",
            (null, _) => $"RPA Control's certificate: must chain to the CA pinned now (SHA-256 {caNow}); the Windows trust store is not used any more.",
            (_, null) => $"RPA Control's certificate: checked against the Windows trust store; the CA pinned before (SHA-256 {caWas}) is not pinned any more.",
            _ when caWas == caNow => $"RPA Control's certificate: must chain to the pinned CA (SHA-256 {caNow}), as before.",
            _ => $"RPA Control's certificate: must chain to the CA pinned now (SHA-256 {caNow}; it was SHA-256 {caWas}).",
        });
        lines.Add($"This is the same machine: its name, its machine id {after.MachineId} and its key in RPA Control stay as they are, and no enrollment token was used.");
        return lines;
    }

    // A proxy as messages show it (InstallProxy.ToString: no PAC URL's query), or null.
    private static string? Shown(string? stored) => stored is null ? null : InstallProxy.Parse(stored).ToString();

    private static string? Fingerprints(string? pem) => pem is null ? null : PinnedCa.Parse(pem).Fingerprints;
}
