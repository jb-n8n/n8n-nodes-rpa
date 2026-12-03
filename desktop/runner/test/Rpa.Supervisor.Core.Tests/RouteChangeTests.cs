using System.Security.Cryptography;
using System.Text;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>
/// rpa set-route (RouteChange): the route of an enrolled machine replaced without an enrollment. Nothing is written
/// unless RPA Control answered by the new route; when it did, connection.json is written once, with the same URL,
/// machine id and key and only the route changed, the proxy's credentials protected and never in clear; the proxy is
/// the one given now; and a pinned CA is never left out: a machine that pins one must be given the CA to pin, else
/// nothing is read, checked or written.
/// </summary>
public sealed class RouteChangeTests : IDisposable
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private static readonly Uri Control = new("https://rpa.example.com/");
    private readonly TestCa _oldCa = TestCa.Create("CN=RPA test old CA");
    private readonly TestCa _newCa = TestCa.Create("CN=RPA test new CA");
    private readonly string _password = "made-up-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(8));
    private readonly List<string> _written = [];
    private readonly List<ControlTransport> _checked = [];

    public void Dispose()
    {
        _oldCa.Dispose();
        _newCa.Dispose();
    }

    // What enrollment wrote: a proxy with credentials and a pinned CA.
    private ConnectionSettings Enrolled() => new(Control, MachineId, "rpa-machine-0a1b2c3d", _oldCa.Certificate.ExportCertificatePem(),
        "http://proxy.example.com:3128/", Protect(ProxyCredential.Of(@"CORP\old", "old-password").ToBytes()));

    // A stand-in for DPAPI: reversible, and the plain bytes are not in what it gives.
    private static string Protect(byte[] plain) => Convert.ToBase64String(plain.Select(b => (byte)(b ^ 0x5A)).ToArray());

    private static string Unprotected(string stored) => Encoding.UTF8.GetString(Convert.FromBase64String(stored).Select(b => (byte)(b ^ 0x5A)).ToArray());

    private static ControlTransport Route(string? proxy, ProxyCredential? credential, TestCa? ca) =>
        new(new ProxySettings(proxy is null ? null : InstallProxy.Parse(proxy), credential, new NoProxyMachine()), ca is null ? null : PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));

    private Task<RouteChangeResult> ApplyAsync(ConnectionSettings current, ControlTransport route, string? problem) =>
        RouteChange.ApplyAsync(current, route, (t, _) =>
        {
            _checked.Add(t);
            return Task.FromResult(problem);
        }, Protect, _written.Add, CancellationToken.None);

    [Fact]
    public async Task When_RPA_Control_answers_by_the_new_route_only_the_route_fields_change_and_the_credentials_stay_protected()
    {
        var before = Enrolled();
        var route = Route("http://proxy2.example.com:8080", ProxyCredential.Of(@"CORP\bot", _password), _newCa);

        var result = await ApplyAsync(before, route, problem: null);

        Assert.True(result.Changed);
        Assert.Same(route, Assert.Single(_checked));
        var text = Assert.Single(_written);
        var after = ConnectionFile.Read(text);
        // The machine's identity: as it was.
        Assert.Equal(before.Url, after.Url);
        Assert.Equal(before.MachineId, after.MachineId);
        Assert.Equal(before.KeyName, after.KeyName);
        // The route: the one given.
        Assert.Equal("http://proxy2.example.com:8080/", after.Proxy);
        Assert.Equal(PinnedCa.Parse(_newCa.Certificate.ExportCertificatePem()).Pem, after.Ca);
        var credential = ProxyCredential.FromBytes(Encoding.UTF8.GetBytes(Unprotected(after.ProxyCredential!)));
        Assert.Equal(@"CORP\bot", credential.User);
        Assert.Equal(_password, credential.ToNetworkCredential().Password);
        // Never in clear, in the file or in what it says.
        Assert.DoesNotContain(_password, text);
        Assert.DoesNotContain(@"CORP\\bot", text);
        Assert.DoesNotContain(result.Lines, l => l.Contains(_password, StringComparison.Ordinal) || l.Contains("CORP", StringComparison.Ordinal));
        var oldPrints = PinnedCa.Parse(_oldCa.Certificate.ExportCertificatePem()).Fingerprints;
        var newPrints = PinnedCa.Parse(_newCa.Certificate.ExportCertificatePem()).Fingerprints;
        Assert.Equal([
            "Proxy: http://proxy2.example.com:8080/ (it was http://proxy.example.com:3128/).",
            "The proxy's user name and password: the ones given now, kept protected for this machine (DPAPI).",
            $"RPA Control's certificate: must chain to the CA pinned now (SHA-256 {newPrints}; it was SHA-256 {oldPrints}).",
            $"This is the same machine: its name, its machine id {MachineId} and its key in RPA Control stay as they are, and no enrollment token was used.",
        ], result.Lines);
    }

    [Fact]
    public async Task When_RPA_Control_does_not_answer_by_the_new_route_nothing_is_written()
    {
        var before = Enrolled();

        var result = await ApplyAsync(before, Route("http://proxy.example.com:3128", ProxyCredential.Of(@"CORP\old", "wrong-password"), _oldCa),
            "the proxy proxy.example.com:3128 did not take the user name and password set for this machine (HTTP 407).");

        Assert.False(result.Changed);
        Assert.Single(_checked);
        Assert.Empty(_written);
        Assert.Equal([
            "RPA Control at rpa.example.com:443 could not be reached by the route given: the proxy proxy.example.com:3128 did not take the user name and password set for this machine (HTTP 407).",
            "Nothing was changed: this machine keeps the route it had, and the RPA Supervisor was not restarted.",
        ], result.Lines);
        Assert.DoesNotContain(result.Lines, l => l.Contains("wrong-password", StringComparison.Ordinal));
    }

    [Fact]
    public async Task The_proxy_is_the_one_given_now_so_a_proxy_not_given_is_removed_and_the_same_CA_keeps_the_pin()
    {
        var before = Enrolled();

        var result = await ApplyAsync(before, Route(null, null, _oldCa), problem: null);

        Assert.True(result.Changed);
        var after = ConnectionFile.Read(Assert.Single(_written));
        Assert.Equal((before.Url, before.MachineId, before.KeyName), (after.Url, after.MachineId, after.KeyName));
        Assert.Null(after.Proxy);
        Assert.Null(after.ProxyCredential);
        Assert.Equal(PinnedCa.Parse(_oldCa.Certificate.ExportCertificatePem()).Pem, after.Ca);
        var oldPrints = PinnedCa.Parse(_oldCa.Certificate.ExportCertificatePem()).Fingerprints;
        Assert.Equal([
            "Proxy: none given any more (it was http://proxy.example.com:3128/): the machine's WinHTTP proxy settings decide, else the connection goes directly.",
            "The proxy's user name and password: none any more; the ones kept before are removed.",
            $"RPA Control's certificate: must chain to the pinned CA (SHA-256 {oldPrints}), as before.",
            $"This is the same machine: its name, its machine id {MachineId} and its key in RPA Control stay as they are, and no enrollment token was used.",
        ], result.Lines);
    }

    [Fact]
    public async Task A_machine_that_pins_a_CA_is_refused_a_route_without_one_before_anything_is_checked_or_written()
    {
        var before = Enrolled();

        var result = await ApplyAsync(before, Route("http://proxy2.example.com:8080", ProxyCredential.Of(@"CORP\bot", _password), null), problem: null);

        Assert.False(result.Changed);
        Assert.Empty(_checked);
        Assert.Empty(_written);
        var oldPrints = PinnedCa.Parse(_oldCa.Certificate.ExportCertificatePem()).Fingerprints;
        var refusal = $"This machine pins RPA Control's CA (SHA-256 {oldPrints}): give -ControlCa with the CA to pin (the same file keeps the pin, another file replaces it). " +
            "rpa set-route does not stop pinning; to stop it, release the machine's name on RPA Control's side (control release <name>) and enroll it again without -ControlCa. Nothing was changed.";
        Assert.Equal([refusal], result.Lines);
        // The same rule the program asks before it reads the proxy's credentials.
        Assert.Equal(refusal, RouteChange.PinRefusal(before, caGiven: false));
        Assert.Null(RouteChange.PinRefusal(before, caGiven: true));
        Assert.Null(RouteChange.PinRefusal(before with { Ca = null }, caGiven: false));
    }

    [Fact]
    public async Task A_route_given_on_a_machine_enrolled_without_one_is_added_and_one_given_again_says_so()
    {
        var bare = new ConnectionSettings(Control, MachineId, "rpa-machine-0a1b2c3d");
        var added = await ApplyAsync(bare, Route("https://wpad.example.com/proxy.pac?key=made-up-key", null, _newCa), problem: null);

        var after = ConnectionFile.Read(_written[^1]);
        Assert.Equal("https://wpad.example.com/proxy.pac?key=made-up-key", after.Proxy);
        var newPrints = PinnedCa.Parse(_newCa.Certificate.ExportCertificatePem()).Fingerprints;
        // A PAC URL's query is never shown.
        Assert.Equal([
            "Proxy: https://wpad.example.com/proxy.pac (none was given before).",
            $"RPA Control's certificate: must chain to the CA pinned now (SHA-256 {newPrints}); the Windows trust store is not used any more.",
            $"This is the same machine: its name, its machine id {MachineId} and its key in RPA Control stay as they are, and no enrollment token was used.",
        ], added.Lines);

        var same = await ApplyAsync(after, Route("https://wpad.example.com/proxy.pac?key=made-up-key", null, _newCa), problem: null);
        Assert.Equal("Proxy: https://wpad.example.com/proxy.pac, as before.", same.Lines[0]);
        Assert.Equal($"RPA Control's certificate: must chain to the pinned CA (SHA-256 {newPrints}), as before.", same.Lines[1]);
        Assert.DoesNotContain(added.Lines.Concat(same.Lines), l => l.Contains("made-up-key", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_write_that_fails_goes_to_the_caller_after_the_check()
    {
        var before = Enrolled();

        var e = await Assert.ThrowsAsync<IOException>(() => RouteChange.ApplyAsync(before, Route(null, null, _oldCa), (_, _) => Task.FromResult<string?>(null),
            Protect, _ => throw new IOException("the disk is full"), CancellationToken.None));

        Assert.Equal("the disk is full", e.Message);
    }

    private sealed class NoProxyMachine : IProxyMachine
    {
        public WinHttpProxy? ReadWinHttp() => null;

        public string? EvaluatePac(Uri pac, Uri url) => null;
    }
}
