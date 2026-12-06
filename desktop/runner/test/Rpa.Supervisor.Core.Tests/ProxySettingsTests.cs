using System.Globalization;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>
/// The route to RPA Control and its certificate rule (ProxySettings, ControlHttp, PinnedCa): the source order (the proxy
/// given at enrollment, else the machine's WinHTTP proxy, else directly) and no fallback when a PAC file fails; the
/// proxy's credentials in no log line, message or text of connection.json; a 407 from the proxy with its own message;
/// and with a pinned CA only a chain that ends in it accepted, so a TLS-inspecting proxy's certificate is refused. The
/// TLS and proxy tests run a real SocketsHttpHandler against a TLS server and a forward proxy on loopback.
/// </summary>
public sealed class ProxySettingsTests : IDisposable
{
    private const string User = @"CORP\rpa-proxy";
    private const string Password = "pr0xy secret; with spaces";

    private readonly string _logFile = Path.Combine(Path.GetTempPath(), $"rpa-proxy-{Guid.NewGuid():N}.log");
    private readonly FileSupervisorLog _log;

    public ProxySettingsTests() =>
        _log = new FileSupervisorLog(_logFile, new FakeTimeProvider(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture)));

    public void Dispose() => File.Delete(_logFile);

    private string LogText() => File.Exists(_logFile) ? File.ReadAllText(_logFile) : "";

    private static readonly Uri Control = new("https://rpa.example.com/");

    // ---- source order

    [Fact]
    public void The_proxy_given_at_enrollment_comes_before_the_machine_s_WinHTTP_proxy()
    {
        var machine = new FakeMachine { WinHttp = new WinHttpProxy("winhttp.example.com:8080", null) };
        var settings = new ProxySettings(InstallProxy.Parse("http://proxy.example.com:3128"), null, machine);

        var route = settings.RouteFor(Control);

        Assert.Equal(ProxySource.Install, route.Source);
        Assert.Equal(new Uri("http://proxy.example.com:3128"), route.Proxy);
        Assert.Equal(0, machine.WinHttpReads);
        Assert.Equal("through the proxy proxy.example.com:3128 set for this machine, with this machine's account if it asks", route.Describe());
    }

    [Fact]
    public void A_PAC_file_given_at_enrollment_decides_for_the_URL()
    {
        var machine = new FakeMachine { WinHttp = new WinHttpProxy("winhttp.example.com:8080", null), Pac = "pac-proxy.example.com:8080;other.example.com:80" };
        var settings = new ProxySettings(InstallProxy.Parse("http://wpad.example.com/proxy.pac"), null, machine);

        var route = settings.RouteFor(Control);

        Assert.Equal(ProxySource.Install, route.Source);
        Assert.Equal(new Uri("http://pac-proxy.example.com:8080"), route.Proxy);
        Assert.Equal(new Uri("http://wpad.example.com/proxy.pac"), machine.PacAsked);
        Assert.Equal(Control, machine.UrlAsked);
        Assert.Contains("that the PAC file http://wpad.example.com/proxy.pac set for this machine names", route.Describe());

        machine.Pac = null;
        var direct = settings.RouteFor(Control);
        Assert.Null(direct.Proxy);
        Assert.Equal(ProxySource.Install, direct.Source);
        Assert.Equal(0, machine.WinHttpReads);
    }

    [Fact]
    public void A_PAC_file_that_fails_stops_the_connection_and_never_falls_back()
    {
        var machine = new FakeMachine { WinHttp = new WinHttpProxy("winhttp.example.com:8080", null), PacFails = true };
        var settings = new ProxySettings(InstallProxy.Parse("http://wpad.example.com/proxy.pac"), null, machine);

        var e = Assert.Throws<ControlRouteException>(() => settings.RouteFor(Control));

        Assert.Equal(ControlRouteProblem.Settings, e.Problem);
        Assert.Equal(0, machine.WinHttpReads);

        machine.PacFails = false;
        machine.Pac = "socks=socks.example.com:1080";
        Assert.Throws<ControlRouteException>(() => settings.RouteFor(Control));
    }

    [Fact]
    public void Without_a_proxy_from_the_enrollment_the_WinHTTP_proxy_then_directly()
    {
        var machine = new FakeMachine { WinHttp = new WinHttpProxy("http=web.example.com:80;https=secure.example.com:8443", "<local>;*.internal.example.com") };
        var settings = new ProxySettings(null, null, machine);

        var route = settings.RouteFor(Control);
        Assert.Equal(ProxySource.WinHttp, route.Source);
        Assert.Equal(new Uri("http://secure.example.com:8443"), route.Proxy);
        Assert.Equal("through the machine's WinHTTP proxy secure.example.com:8443, with this machine's account if it asks", route.Describe());

        var bypassed = settings.RouteFor(new Uri("https://rpa.internal.example.com:8443/"));
        Assert.Equal(ProxySource.WinHttp, bypassed.Source);
        Assert.Null(bypassed.Proxy);
        Assert.Null(settings.RouteFor(new Uri("https://rpa/")).Proxy);

        machine.WinHttp = null;
        var direct = settings.RouteFor(Control);
        Assert.Equal(ProxySource.Direct, direct.Source);
        Assert.Null(direct.Proxy);
        Assert.Equal("directly: no proxy is set for this machine, and the machine's WinHTTP settings name none", direct.Describe());
    }

    [Fact]
    public void WinHTTP_settings_that_cannot_be_read_stop_the_connection()
    {
        var settings = new ProxySettings(null, null, new FakeMachine { WinHttpFails = true });

        Assert.Equal(ControlRouteProblem.Settings, Assert.Throws<ControlRouteException>(() => settings.RouteFor(Control)).Problem);
    }

    [Fact]
    public void Credentials_go_only_with_a_proxy_given_at_enrollment()
    {
        Assert.Throws<ControlRouteException>(() => new ProxySettings(null, ProxyCredential.Of(User, Password), new FakeMachine()));
    }

    [Theory]
    [InlineData("http://proxy.example.com:3128", "http://proxy.example.com:3128/", null)]
    [InlineData("proxy.example.com:3128", "http://proxy.example.com:3128/", null)]
    [InlineData(" http://10.0.0.5:8080/ ", "http://10.0.0.5:8080/", null)]
    [InlineData("http://proxy.example.com", "http://proxy.example.com/", null)]
    [InlineData("http://wpad.example.com/proxy.pac", null, "http://wpad.example.com/proxy.pac")]
    [InlineData("https://config.example.com/pac?site=1", null, "https://config.example.com/pac?site=1")]
    public void A_proxy_is_an_address_or_the_URL_of_a_PAC_file(string text, string? address, string? pac)
    {
        var proxy = InstallProxy.Parse(text);

        Assert.Equal(address, proxy.Address?.AbsoluteUri);
        Assert.Equal(pac, proxy.Pac?.AbsoluteUri);
        Assert.Equal(proxy, InstallProxy.Parse(proxy.Stored));
    }

    [Theory]
    [InlineData("http://rpa-proxy:s3cr3tvalue@proxy.example.com:3128")]
    [InlineData("rpa-proxy:s3cr3tvalue@proxy.example.com:3128")]
    [InlineData("http://rpa-proxy:s3cr3tvalue@wpad.example.com/proxy.pac")]
    public void A_proxy_with_a_user_name_or_password_in_it_is_refused_without_repeating_it(string text)
    {
        var e = Assert.Throws<ControlRouteException>(() => InstallProxy.Parse(text));

        Assert.DoesNotContain("s3cr3tvalue", e.Message);
        Assert.DoesNotContain("rpa-proxy", e.Message);
        Assert.Contains("-ProxyCredentialFile", e.Message);
    }

    [Theory]
    [InlineData("")]
    [InlineData("https://proxy.example.com:3128")]
    [InlineData("socks5://proxy.example.com:1080")]
    [InlineData("file:///C:/proxy.pac")]
    [InlineData("http://proxy.example.com:3128/#x")]
    [InlineData("http://proxy.example.com:3128\nX-Injected: 1")]
    [InlineData("http://proxy.example.com:99999")]
    public void A_proxy_that_is_not_one_is_refused(string text)
    {
        Assert.Equal(ControlRouteProblem.Settings, Assert.Throws<ControlRouteException>(() => InstallProxy.Parse(text)).Problem);
    }

    [Theory]
    [InlineData("proxy.example.com:8080", "https://rpa.example.com/", "http://proxy.example.com:8080/")]
    [InlineData("http://proxy.example.com:8080", "wss://rpa.example.com/", "http://proxy.example.com:8080/")]
    [InlineData("proxy.example.com", "https://rpa.example.com/", "http://proxy.example.com/")]
    [InlineData("http=web.example.com:80;https=secure.example.com:443", "https://rpa.example.com/", "http://secure.example.com:443/")]
    [InlineData("http=web.example.com:80", "https://rpa.example.com/", null)]
    [InlineData("socks=socks.example.com:1080 general.example.com:3128", "https://rpa.example.com/", "http://general.example.com:3128/")]
    [InlineData("https=https://secure.example.com:443", "https://rpa.example.com/", null)]
    [InlineData("first.example.com:1;second.example.com:2", "https://rpa.example.com/", "http://first.example.com:1/")]
    [InlineData("", "https://rpa.example.com/", null)]
    public void A_proxy_list_gives_the_proxy_for_the_scheme(string list, string url, string? expected)
    {
        Assert.Equal(expected, ProxyLists.Pick(list, new Uri(url))?.AbsoluteUri);
    }

    [Theory]
    [InlineData("<local>", "https://rpa/", true)]
    [InlineData("<local>", "https://rpa.example.com/", false)]
    [InlineData("*.example.com", "https://rpa.example.com/", true)]
    [InlineData("*.example.com", "https://example.org/", false)]
    [InlineData("RPA.Example.com", "https://rpa.example.com/", true)]
    [InlineData("10.0.*", "https://10.0.3.4:8443/", true)]
    [InlineData("rpa.example.com:8443", "https://rpa.example.com:8443/", true)]
    [InlineData("rpa.example.com:8443", "https://rpa.example.com/", false)]
    [InlineData("http://rpa.example.com", "https://rpa.example.com/", false)]
    [InlineData("https://rpa.example.com", "wss://rpa.example.com/", true)]
    [InlineData("other.example.com; *.corp", "https://rpa.corp/", true)]
    [InlineData("", "https://rpa.example.com/", false)]
    public void A_bypass_list_names_hosts_with_wildcards(string bypass, string url, bool bypassed)
    {
        Assert.Equal(bypassed, ProxyLists.Bypassed(bypass, new Uri(url)));
    }

    // ---- credentials go only to a proxy an administrator chose

    public static TheoryData<string, string, string?> CredentialCases => new()
    {
        // route, auth type, what the proxy gets: stored, default (this machine's account) or nothing
        { "address", "Basic", "stored" },
        { "address", "Negotiate", "stored" },
        { "https PAC", "Negotiate", "stored" },
        { "https PAC", "NTLM", "stored" },
        { "https PAC", "Basic", null },
        { "http PAC", "Negotiate", null },
        { "http PAC", "NTLM", null },
        { "http PAC", "Basic", null },
        { "http PAC", "Digest", null },
        { "WinHTTP", "Negotiate", "default" },
        { "WinHTTP", "Basic", null },
        { "direct", "Negotiate", null },
    };

    [Theory]
    [MemberData(nameof(CredentialCases))]
    public void A_proxy_gets_credentials_only_when_an_administrator_chose_it(string how, string authType, string? expected)
    {
        var machine = new FakeMachine { Pac = "pac-proxy.example.com:8080", WinHttp = how == "WinHTTP" ? new WinHttpProxy("winhttp.example.com:8080", null) : null };
        var stored = ProxyCredential.Of(User, Password);
        var settings = how switch
        {
            "address" => new ProxySettings(InstallProxy.Parse("http://proxy.example.com:3128"), stored, machine),
            "https PAC" => new ProxySettings(InstallProxy.Parse("https://wpad.example.com/proxy.pac"), stored, machine),
            "http PAC" => new ProxySettings(InstallProxy.Parse("http://wpad.example.com/proxy.pac"), null, machine),
            _ => new ProxySettings(null, null, machine),
        };
        var route = settings.RouteFor(Control);

        var given = ControlHttp.CredentialFor(route, settings.Credential, authType);

        switch (expected)
        {
            case "stored":
                Assert.Equal(Password, given?.Password);
                break;
            case "default":
                Assert.Same(CredentialCache.DefaultNetworkCredentials, given);
                break;
            default:
                Assert.Null(given);
                break;
        }
    }

    [Fact]
    public void Credentials_with_a_PAC_file_fetched_over_http_are_refused()
    {
        var e = Assert.Throws<ControlRouteException>(() =>
            new ProxySettings(InstallProxy.Parse("http://wpad.example.com/proxy.pac"), ProxyCredential.Of(User, Password), new FakeMachine()));

        Assert.Contains(InstallProxy.ClearTextPacRule, e.Message);
        Assert.DoesNotContain(Password, e.Message);
        Assert.True(InstallProxy.Parse("wpad.example.com/proxy.pac").IsClearTextPac);
        Assert.False(InstallProxy.Parse("https://wpad.example.com/proxy.pac").IsClearTextPac);
        Assert.False(InstallProxy.Parse("http://proxy.example.com:3128").IsClearTextPac);
    }

    [Fact]
    public async Task A_proxy_a_PAC_file_over_http_names_gets_no_credential_and_its_407_says_why()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, Password));
        var proxyUri = new Uri(proxy.Address);
        var settings = new ProxySettings(InstallProxy.Parse("http://wpad.example.com/proxy.pac?token=s3cr3tq"), null,
            new FakeMachine { Pac = proxyUri.Authority });

        using var handler = (DelegatingHandler)ControlHttp.Handler(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), new RouteLog(_log, "127.0.0.1").Routed);
        using var http = new HttpMessageInvoker(handler);
        var e = await Assert.ThrowsAsync<ControlRouteException>(() => http.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(server.Url, "/healthz")), CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Equal(ControlRouteProblem.ProxyAuthentication, e.Problem);
        Assert.Equal($"the proxy {proxyUri.Authority} that the PAC file http://wpad.example.com/proxy.pac names asks for sign-in (HTTP 407), and no credential was sent to it: {InstallProxy.ClearTextPacRule}. Give -Proxy the proxy's address, or a PAC file's https:// URL (on a machine that is enrolled, with rpa set-route).", e.Message);
        Assert.Equal(0, proxy.Authorizations);
        // What the handler itself would give that proxy, whatever it asks for.
        var given = Assert.IsType<SocketsHttpHandler>(handler.InnerHandler).Proxy!.Credentials!;
        foreach (var authType in new[] { "Basic", "Digest", "NTLM", "Negotiate" }) Assert.Null(given.GetCredential(proxyUri, authType));
        Assert.Contains($"goes through the proxy {proxyUri.Authority} that the PAC file http://wpad.example.com/proxy.pac set for this machine names, with no credential (the PAC file is fetched over http)", LogText());
    }

    [Fact]
    public async Task A_proxy_an_https_PAC_file_names_gets_the_credentials_but_never_in_Basic()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, Password));
        var proxyUri = new Uri(proxy.Address);
        var settings = new ProxySettings(InstallProxy.Parse("https://wpad.example.com/proxy.pac"), ProxyCredential.Of(User, Password),
            new FakeMachine { Pac = proxyUri.Authority });

        using var handler = (DelegatingHandler)ControlHttp.Handler(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));
        using var http = new HttpMessageInvoker(handler);
        var e = await Assert.ThrowsAsync<ControlRouteException>(() => http.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(server.Url, "/healthz")), CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Contains("only to a proxy given by its address", e.Message);
        Assert.Equal(0, proxy.Authorizations);
        var given = Assert.IsType<SocketsHttpHandler>(handler.InnerHandler).Proxy!.Credentials!;
        Assert.Null(given.GetCredential(proxyUri, "Basic"));
        Assert.Equal(Password, given.GetCredential(proxyUri, "Negotiate")?.Password);
        Assert.Null(given.GetCredential(new Uri("http://another-proxy.example.com:3128"), "Negotiate"));
    }

    [Fact]
    public void A_PAC_URL_s_query_is_never_shown()
    {
        const string query = "token=s3cr3tq";
        var pac = InstallProxy.Parse($"https://wpad.example.com/proxy.pac?{query}");
        var machine = new FakeMachine { Pac = "pac-proxy.example.com:8080" };
        var settings = new ProxySettings(pac, null, machine);

        Assert.Contains(query, pac.Stored);
        Assert.Equal("https://wpad.example.com/proxy.pac", pac.ToString());
        var route = settings.RouteFor(Control);
        Assert.DoesNotContain(query, route.Describe());
        Assert.DoesNotContain(query, route.ToString());
        new RouteLog(_log, "rpa.example.com:443").Routed(route);
        machine.Pac = null;
        new RouteLog(_log, "rpa.example.com:443").Routed(settings.RouteFor(Control));
        machine.Pac = "socks=socks.example.com:1080";
        var e = Assert.Throws<ControlRouteException>(() => settings.RouteFor(Control));
        Assert.DoesNotContain(query, e.Message);
        Assert.Contains("https://wpad.example.com/proxy.pac", e.Message);
        Assert.DoesNotContain(query, LogText());
        Assert.Contains("https://wpad.example.com/proxy.pac", LogText());
    }

    // ---- credentials

    [Fact]
    public void A_proxy_credential_is_never_shown()
    {
        var credential = ProxyCredential.Of(User, Password);

        Assert.DoesNotContain(Password, credential.ToString());
        Assert.DoesNotContain("rpa-proxy", credential.ToString());
        var network = credential.ToNetworkCredential();
        Assert.Equal("CORP", network.Domain);
        Assert.Equal("rpa-proxy", network.UserName);
        Assert.Equal(Password, network.Password);
        Assert.Equal(User, ProxyCredential.FromBytes(credential.ToBytes()).User);

        foreach (var (user, password) in new[] { ("", Password), (User, ""), ("a\nb", Password), (User, "line\nbreak") })
        {
            var e = Assert.Throws<ControlRouteException>(() => ProxyCredential.Of(user, password));
            Assert.DoesNotContain(Password, e.Message);
            Assert.DoesNotContain("line", e.Message);
        }
        var garbled = Assert.Throws<InvalidDataException>(() => ProxyCredential.FromBytes(Encoding.UTF8.GetBytes($"{{\"user\":\"{Password}\"}}")));
        Assert.DoesNotContain(Password, garbled.Message);
    }

    [Fact]
    public void Connection_json_keeps_the_proxy_the_CA_and_only_the_protected_credential()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        var pinned = PinnedCa.Parse(ca.Certificate.ExportCertificatePem());
        var protectedCredential = Convert.ToBase64String(RandomNumberGenerator.GetBytes(64));
        var settings = new ConnectionSettings(new Uri("https://rpa.example.com"), "i8AdfsWD1_s4V5Rk6lEhRg", "rpa-machine-0a1b2c3d",
            pinned.Pem, "http://proxy.example.com:3128/", protectedCredential);

        var text = ConnectionFile.Write(settings);
        var read = ConnectionFile.Read(text);

        Assert.Equal(settings, read);
        Assert.DoesNotContain(Password, text);
        Assert.Throws<InvalidDataException>(() => ConnectionFile.Read(text.Replace("http://proxy.example.com:3128/", "http://u:p@proxy.example.com:3128/", StringComparison.Ordinal)));
        Assert.Throws<InvalidDataException>(() => ConnectionFile.Read(ConnectionFile.Write(settings with { Proxy = null })));
        Assert.Throws<InvalidDataException>(() => ConnectionFile.Read(ConnectionFile.Write(settings with { ProxyCredential = "not base64!" })));
        Assert.Throws<InvalidDataException>(() => ConnectionFile.Read(text.Replace("MII", "XXX", StringComparison.Ordinal)));
    }

    [Fact]
    public void A_transport_from_connection_json_unprotects_the_credential_and_reads_the_pin()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        var credential = ProxyCredential.Of(User, Password);
        var stored = Convert.ToBase64String(credential.ToBytes());
        var settings = new ConnectionSettings(Control, "i8AdfsWD1_s4V5Rk6lEhRg", "rpa-machine-0a1b2c3d", ca.Certificate.ExportCertificatePem(), "proxy.example.com:3128", stored);

        var transport = ControlTransport.From(settings, new FakeMachine(), text => Convert.FromBase64String(text));

        Assert.Equal(User, transport.Proxy.Credential!.User);
        Assert.Equal("through the proxy proxy.example.com:3128 set for this machine, with the user name and password set with it", transport.Proxy.RouteFor(Control).Describe());
        Assert.Contains(Convert.ToHexString(ca.Certificate.GetCertHash(HashAlgorithmName.SHA256)).ToLowerInvariant(), transport.DescribeCertificate());
        Assert.Equal("is checked against the Windows trust store", ControlTransport.From(settings with { Ca = null, Proxy = null, ProxyCredential = null }, new FakeMachine(), _ => []).DescribeCertificate());
    }

    // ---- the pinned CA

    [Fact]
    public void A_pinned_CA_is_a_root_given_as_PEM_or_DER_without_a_key()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        using var other = TestCa.Create("CN=Another CA");
        var now = DateTimeOffset.UtcNow;

        Assert.Single(PinnedCa.FromBytes(ca.Certificate.Export(X509ContentType.Cert), now).Certificates);
        Assert.Equal(2, PinnedCa.FromBytes(Encoding.ASCII.GetBytes(ca.Certificate.ExportCertificatePem() + "\n" + other.Certificate.ExportCertificatePem()), now).Certificates.Count);

        using var leaf = ca.Issue("127.0.0.1");
        Assert.Throws<InvalidDataException>(() => PinnedCa.FromBytes(Encoding.ASCII.GetBytes(leaf.ExportCertificatePem()), now));
        Assert.Throws<InvalidDataException>(() => PinnedCa.FromBytes(Encoding.ASCII.GetBytes(ca.Certificate.ExportCertificatePem() + ca.Key.ExportPkcs8PrivateKeyPem()), now));
        Assert.Throws<InvalidDataException>(() => PinnedCa.FromBytes(Encoding.ASCII.GetBytes("not a certificate"), now));
        Assert.Throws<InvalidDataException>(() => PinnedCa.FromBytes([], now));
        Assert.Throws<InvalidDataException>(() => PinnedCa.FromBytes(ca.Certificate.Export(X509ContentType.Cert), now.AddDays(30)));
        // In connection.json the time is not checked: an expired pin is refused by TLS, with the pinned CA's message.
        Assert.Single(PinnedCa.Parse(ca.Certificate.ExportCertificatePem()).Certificates);
    }

    // The handler's own check only notes why TLS refused a certificate, for the message: it accepts exactly what .NET
    // found nothing wrong with.
    [Fact]
    public void The_handler_never_turns_the_certificate_check_off_and_pins_the_CA_when_given()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        var proxy = new ProxySettings(null, null, new FakeMachine());
        SslPolicyErrors[] refused =
        [
            SslPolicyErrors.RemoteCertificateNameMismatch,
            SslPolicyErrors.RemoteCertificateChainErrors,
            SslPolicyErrors.RemoteCertificateNotAvailable,
            SslPolicyErrors.RemoteCertificateNameMismatch | SslPolicyErrors.RemoteCertificateChainErrors,
        ];

        using var plain = (DelegatingHandler)ControlHttp.Handler(proxy, null);
        var inner = Assert.IsType<SocketsHttpHandler>(plain.InnerHandler);
        var check = inner.SslOptions.RemoteCertificateValidationCallback;
        Assert.NotNull(check);
        Assert.True(check(new object(), null, null, SslPolicyErrors.None));
        foreach (var errors in refused) Assert.False(check(new object(), null, null, errors));
        Assert.Null(inner.SslOptions.CertificateChainPolicy);
        Assert.False(inner.AllowAutoRedirect);
        Assert.Null(inner.Credentials);

        using var pinned = (DelegatingHandler)ControlHttp.Handler(proxy, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));
        var pinnedInner = Assert.IsType<SocketsHttpHandler>(pinned.InnerHandler);
        var pinnedCheck = pinnedInner.SslOptions.RemoteCertificateValidationCallback;
        Assert.NotNull(pinnedCheck);
        Assert.True(pinnedCheck(new object(), null, null, SslPolicyErrors.None));
        foreach (var errors in refused) Assert.False(pinnedCheck(new object(), null, null, errors));
        var policy = pinnedInner.SslOptions.CertificateChainPolicy!;
        Assert.Equal(X509ChainTrustMode.CustomRootTrust, policy.TrustMode);
        Assert.Equal(ca.Certificate.Thumbprint, Assert.Single(policy.CustomTrustStore).Thumbprint);
    }

    [Fact]
    public async Task With_a_pinned_CA_its_chain_is_accepted_and_another_refused()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        using var other = TestCa.Create("CN=Another CA");
        await using var server = TlsServer.Start(ca);
        var direct = new ProxySettings(null, null, new FakeMachine());

        Assert.Null(await ReachAsync(direct, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), server.Url));

        using var handler = ControlHttp.Handler(direct, PinnedCa.Parse(other.Certificate.ExportCertificatePem()));
        using var http = new HttpMessageInvoker(handler);
        var e = await Assert.ThrowsAsync<ControlRouteException>(() => http.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(server.Url, "/healthz")), CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(ControlRouteProblem.PinnedCa, e.Problem);
        Assert.Contains(Convert.ToHexString(other.Certificate.GetCertHash(HashAlgorithmName.SHA256)).ToLowerInvariant(), e.Message);
        Assert.Contains("bypass list", e.Message);
        Assert.Contains(e.Message.TrimEnd('.'), await ReachAsync(direct, PinnedCa.Parse(other.Certificate.ExportCertificatePem()), server.Url));
    }

    // RPA Control's certificate is for 127.0.0.1, and the machine asks for localhost: the name is the cause, not the
    // chain, so neither the pinned CA nor a proxy is named.
    [Fact]
    public async Task A_certificate_for_another_name_is_refused_for_its_name_alone_when_its_chain_is_the_pinned_one()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        var direct = new ProxySettings(null, null, new FakeMachine());
        var localhost = new UriBuilder(server.Url) { Host = "localhost" }.Uri;

        var e = await RefusedAsync(direct, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), localhost);

        Assert.Equal(ControlRouteProblem.Certificate, e.Problem);
        Assert.Equal("RPA Control's certificate was refused (RemoteCertificateNameMismatch): it is not for localhost. Use a name it is for in RPA Control's address, or give RPA Control a certificate for localhost.", e.Message);
        Assert.DoesNotContain("pinned", e.Message);
        Assert.DoesNotContain("bypass list", e.Message);
        Assert.Equal(0, server.Requests);
    }

    [Fact]
    public async Task A_certificate_for_another_name_and_of_another_chain_is_refused_for_both()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        using var other = TestCa.Create("CN=Another CA");
        await using var server = TlsServer.Start(ca);
        var direct = new ProxySettings(null, null, new FakeMachine());
        var localhost = new UriBuilder(server.Url) { Host = "localhost" }.Uri;
        var pinned = PinnedCa.Parse(other.Certificate.ExportCertificatePem());

        var e = await RefusedAsync(direct, pinned, localhost);

        Assert.Equal(ControlRouteProblem.PinnedCa, e.Problem);
        Assert.StartsWith("RPA Control's certificate was refused (RemoteCertificateNameMismatch, RemoteCertificateChainErrors: ", e.Message);
        Assert.Contains($"): it is not for localhost, and only a certificate that chains to the CA pinned for this machine (SHA-256 {pinned.Fingerprints}) is accepted. Use a name it is for in RPA Control's address, or give RPA Control a certificate for localhost. A proxy that inspects TLS shows this machine a certificate of its own: put RPA Control's host on that proxy's bypass list.", e.Message);
    }

    // Without a pinned CA the Windows trust store decides, and the test CA is not in it.
    [Fact]
    public async Task Without_a_pinned_CA_a_chain_the_trust_store_refuses_is_said_so_with_what_to_do()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        var direct = new ProxySettings(null, null, new FakeMachine());

        var e = await RefusedAsync(direct, null, server.Url);

        Assert.Equal(ControlRouteProblem.Certificate, e.Problem);
        // What the check found, in .NET's names, not the text of the exception TLS threw for the refusal.
        Assert.StartsWith("RPA Control's certificate was refused (RemoteCertificateChainErrors: ", e.Message);
        Assert.DoesNotContain("ValidationCallback", e.Message);
        Assert.EndsWith("): the Windows trust store does not accept its chain. A proxy that inspects TLS shows this machine a certificate of its own: put RPA Control's host on that proxy's bypass list. If RPA Control's certificate comes from your own CA, give that CA's certificate with -ControlCa (on a machine that is enrolled, with rpa set-route).", e.Message);
        Assert.DoesNotContain("it is not for", e.Message);
        Assert.DoesNotContain("pinned", e.Message);
    }

    [Fact]
    public async Task With_a_pinned_CA_an_inspecting_proxy_s_certificate_is_refused()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        using var inspector = TestCa.Create("CN=Inspecting proxy CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: null, inspectWith: inspector);
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), null, new FakeMachine());

        var problem = await ReachAsync(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), server.Url);

        Assert.NotNull(problem);
        Assert.Contains("only a certificate that chains to the CA pinned for this machine", problem);
        Assert.Equal(1, proxy.Tunnels);
        Assert.Equal(0, server.Requests);
        // The inspector's own CA pinned: its certificate is accepted, so the refusal above is the pin's.
        Assert.Null(await ReachAsync(settings, PinnedCa.Parse(inspector.Certificate.ExportCertificatePem()), server.Url));
    }

    // ---- through an authenticating proxy

    [Fact]
    public async Task A_proxy_that_asks_for_credentials_without_them_gives_its_own_message()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, Password));
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), null, new FakeMachine());

        using var handler = ControlHttp.Handler(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));
        using var http = new HttpMessageInvoker(handler);
        var e = await Assert.ThrowsAsync<ControlRouteException>(() => http.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(server.Url, "/healthz")), CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Equal(ControlRouteProblem.ProxyAuthentication, e.Problem);
        Assert.Equal($"the proxy {new Uri(proxy.Address).Authority} asks for a user name and password (HTTP 407), and did not take this machine's account. Give -Proxy and the proxy's credentials (-ProxyCredentialFile or -ProxyCredential; on a machine that is enrolled, with rpa set-route).", e.Message);
        Assert.Equal(0, server.Requests);
    }

    [Fact]
    public async Task A_proxy_that_refuses_the_credentials_says_so_and_no_log_or_message_holds_them()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, "the right one"));
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), ProxyCredential.Of(User, Password), new FakeMachine());
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var route = new RouteLog(_log, "127.0.0.1");

        using var handler = ControlHttp.Handler(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), route.Routed);
        using var http = new HttpMessageInvoker(handler);
        var e = await Assert.ThrowsAsync<EnrollmentException>(() =>
            Enrollment.EnrollAsync(http, server.Url, "rpa_et_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM", "BOTPC-01", key, _log, CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Contains("did not take the user name and password set for this machine (HTTP 407)", e.Message);
        Assert.True(proxy.Authorizations > 0, "the proxy was offered the credentials");
        var log = LogText();
        Assert.Contains("did not take the user name and password set for this machine (HTTP 407)", log);
        Assert.Contains($"goes through the proxy {new Uri(proxy.Address).Authority} set for this machine, with the user name and password set with it", log);
        foreach (var secret in new[] { Password, "rpa-proxy", Convert.ToBase64String(Encoding.UTF8.GetBytes($"rpa-proxy:{Password}")) })
        {
            Assert.DoesNotContain(secret, log);
            Assert.DoesNotContain(secret, e.Message);
        }
    }

    [Fact]
    public async Task Through_an_authenticating_proxy_with_the_pinned_CA_RPA_Control_answers_and_never_sees_the_credentials()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, Password));
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), ProxyCredential.Of(User, Password), new FakeMachine());

        Assert.Null(await ReachAsync(settings, PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), server.Url));

        Assert.Equal(1, proxy.Tunnels);
        Assert.Equal(1, server.Requests);
        Assert.DoesNotContain("authorization", server.Headers, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task The_machine_leg_and_a_data_channel_go_through_the_same_proxy_and_get_the_same_message()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        await using var proxy = ForwardProxy.Start(credential: (User, Password));
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), null, new FakeMachine());
        var pinned = PinnedCa.Parse(ca.Certificate.ExportCertificatePem());
        var wss = new UriBuilder(server.Url) { Scheme = "wss", Port = server.Url.Port };

        using var legHandler = ControlHttp.Handler(settings, pinned);
        var leg = await Assert.ThrowsAnyAsync<Exception>(() =>
            new ControlWebSocketFactory(legHandler).ConnectAsync(new Uri(wss.Uri, "/v1/machine"), new Dictionary<string, string>(), CancellationToken.None).WaitAsync(Patience.Limit));
        using var channelHandler = ControlHttp.Handler(settings, pinned);
        var channel = await Assert.ThrowsAnyAsync<Exception>(() =>
            new ControlDataChannelDialer(channelHandler).ConnectAsync(new DataChannelRequest(new Uri(wss.Uri, "/v1/data/0a1b"), "0a1b", "RPA-Signature x y"), CancellationToken.None).WaitAsync(Patience.Limit));

        foreach (var e in new[] { leg, channel })
        {
            Assert.Equal(ControlRouteProblem.ProxyAuthentication, ControlRouteException.In(e)?.Problem);
            Assert.Contains("asks for a user name and password (HTTP 407)", ControlConnector.Describe(e));
            Assert.Contains("asks for a user name and password (HTTP 407)", ControlConnector.Explain(e));
        }
        Assert.Equal(0, server.Requests);
    }

    [Fact]
    public async Task A_proxy_that_cannot_be_reached_is_named()
    {
        var closed = new TcpListener(IPAddress.Loopback, 0);
        closed.Start();
        var port = ((IPEndPoint)closed.LocalEndpoint).Port;
        closed.Stop();
        var settings = new ProxySettings(InstallProxy.Parse($"http://127.0.0.1:{port}"), null, new FakeMachine());

        var problem = await ReachAsync(settings, null, new Uri("https://127.0.0.1:1/"));

        Assert.StartsWith($"the proxy 127.0.0.1:{port} could not be reached", problem);
    }

    [Fact]
    public async Task A_proxy_that_refuses_the_tunnel_is_named_with_its_status()
    {
        await using var proxy = ForwardProxy.Start(credential: null, refuseWith: 403);
        var settings = new ProxySettings(InstallProxy.Parse(proxy.Address), null, new FakeMachine());

        var problem = await ReachAsync(settings, null, new Uri("https://127.0.0.1:1/"));

        Assert.Equal($"the proxy {new Uri(proxy.Address).Authority} refused to open a connection to RPA Control (HTTP 403). Check that it lets this machine reach RPA Control's host and port", problem);
    }

    // ---- what counts as RPA Control's answer: its refusal of a call without a credential

    private const string NotControl = "RPA Control did not answer at this address: something else answered /healthz";
    private const string Marker = "body-marker-7c2d";

    [Fact]
    public async Task RPA_Control_s_refusal_of_a_call_without_a_credential_says_it_answers_and_the_check_sends_none()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca);
        var transport = new ControlTransport(new ProxySettings(null, null, new FakeMachine()), PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));

        var problem = await ControlReach.CheckAsync(transport, server.Url, null, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Null(problem);
        Assert.Equal(1, server.Requests);
        Assert.StartsWith("GET /healthz ", server.Headers);
        Assert.DoesNotContain("authorization", server.Headers, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task A_200_is_something_else_at_that_address_and_its_body_is_never_shown()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca, Http.Answer(200, $"{{\"status\":\"{Marker}\"}}"));
        var transport = new ControlTransport(new ProxySettings(null, null, new FakeMachine()), PinnedCa.Parse(ca.Certificate.ExportCertificatePem()));

        var problem = await ControlReach.CheckAsync(transport, server.Url, null, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.NotNull(problem);
        Assert.Equal($"{NotControl} (HTTP 200)", problem.Reason);
        Assert.Equal($"Check that 127.0.0.1 port {server.Url.Port} is RPA Control's address, and that RPA Control has started.", problem.Advice);
        Assert.DoesNotContain(Marker, problem.ToString());
    }

    [Theory]
    [InlineData("{\"error\":\"forbidden\",\"message\":\"" + Marker + "\"}")]
    [InlineData("{\"error\":\"unauthorized\"}")]
    [InlineData("{\"error\":\"unauthorized\",\"message\":\"" + Marker + "\"} and more")]
    [InlineData("<html><body>" + Marker + "</body></html>")]
    [InlineData("")]
    public async Task A_401_without_RPA_Control_s_refusal_in_its_body_is_something_else(string body)
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca, Http.Answer(401, body, "WWW-Authenticate: Bearer\r\n"));

        var problem = await ReachAsync(new ProxySettings(null, null, new FakeMachine()), PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), server.Url);

        Assert.Equal($"{NotControl} (HTTP 401)", problem);
        Assert.Equal(1, server.Requests);
    }

    [Fact]
    public async Task Another_status_is_said_as_it_is()
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        await using var server = TlsServer.Start(ca, Http.Answer(503, $"{{\"error\":\"not_leader\",\"message\":\"{Marker}\"}}"));

        var problem = await ReachAsync(new ProxySettings(null, null, new FakeMachine()), PinnedCa.Parse(ca.Certificate.ExportCertificatePem()), server.Url);

        Assert.Equal("/healthz answered HTTP 503", problem);
    }

    // With a Content-Length, and without one (the body ends with the connection): a refusal of exactly MaxBodyBytes is
    // RPA Control's, one byte more is not, whatever it holds.
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_body_longer_than_the_limit_is_not_RPA_Control_s(bool length)
    {
        using var ca = TestCa.Create("CN=RPA test CA");
        var pinned = PinnedCa.Parse(ca.Certificate.ExportCertificatePem());
        var direct = new ProxySettings(null, null, new FakeMachine());
        var refusal = "{\"error\":\"unauthorized\",\"message\":\"This call needs a credential.\"}".PadRight(ControlReach.MaxBodyBytes);
        await using var atLimit = TlsServer.Start(ca, Http.Answer(401, refusal, "WWW-Authenticate: Bearer\r\n", length));
        await using var overLimit = TlsServer.Start(ca, Http.Answer(401, refusal + " ", "WWW-Authenticate: Bearer\r\n", length));

        Assert.Null(await ReachAsync(direct, pinned, atLimit.Url));
        Assert.Equal($"{NotControl} (HTTP 401)", await ReachAsync(direct, pinned, overLimit.Url));
    }

    // ---- what the reach check says to do, by the route and the kind of failure

    [Fact]
    public void A_name_DNS_does_not_know_is_told_by_the_error_code_under_it_and_gets_advice_about_DNS_and_none_about_a_proxy()
    {
        var noData = new HttpRequestException(HttpRequestError.ConnectionError, "made up", new SocketException((int)SocketError.NoData));
        var notFound = new HttpRequestException(HttpRequestError.NameResolutionError, "made up");
        var refused = new HttpRequestException(HttpRequestError.ConnectionError, "made up", new SocketException((int)SocketError.ConnectionRefused));

        Assert.Equal(ControlReach.Failure.Name, ControlReach.KindOf(noData));
        Assert.Equal(ControlReach.Failure.Name, ControlReach.KindOf(notFound));
        Assert.Equal(ControlReach.Failure.Connection, ControlReach.KindOf(refused));
        Assert.Equal(ControlReach.Failure.Explained, ControlReach.KindOf(new ControlRouteException(ControlRouteProblem.PinnedCa, "made up")));
        var advice = ControlReach.Advice(ControlReach.Failure.Name, new ControlRoute(ProxySource.Direct, null, null, false), new Uri("https://rpa.example.com:8443/"));
        Assert.Equal("This machine's DNS does not know rpa.example.com: check the name, or add it to DNS or to this machine's hosts file.", advice);
    }

    // Route: Direct, WinHttp (its proxy), WinHttpBypass (its settings leave RPA Control out), Install (the proxy set for
    // this machine).
    [Theory]
    [InlineData("Connection", "Direct", "Nothing took the connection at rpa.example.com port 8443: check that RPA Control runs there and that no firewall blocks that port.")]
    [InlineData("Timeout", "Direct", "Check that RPA Control runs at rpa.example.com port 8443 and that no firewall drops that port.")]
    [InlineData("Connection", "WinHttp", "The connection went through the machine's WinHTTP proxy proxy.example.com:3128, with this machine's account if it asks: check that this proxy lets this machine reach rpa.example.com port 8443.")]
    [InlineData("Name", "WinHttpBypass", "This machine's DNS does not know rpa.example.com: check the name, or add it to DNS or to this machine's hosts file. The connection went directly: the machine's WinHTTP proxy settings leave RPA Control out (their bypass list, or no proxy for https).")]
    [InlineData("Connection", "Install", "The connection went through the proxy proxy.example.com:3128 set for this machine")]
    [InlineData("Answer", "Direct", "Check that rpa.example.com port 8443 is RPA Control's address, and that RPA Control has started.")]
    [InlineData("Explained", "Install", null)]
    public void The_advice_fits_the_route_the_request_took_and_the_kind_of_failure(string kind, string route, string? expected)
    {
        var proxy = new Uri("http://proxy.example.com:3128");
        var taken = route switch
        {
            "WinHttp" => new ControlRoute(ProxySource.WinHttp, proxy, null, false),
            "WinHttpBypass" => new ControlRoute(ProxySource.WinHttp, null, null, false),
            "Install" => new ControlRoute(ProxySource.Install, proxy, null, false),
            _ => new ControlRoute(ProxySource.Direct, null, null, false),
        };

        var advice = ControlReach.Advice(Enum.Parse<ControlReach.Failure>(kind), taken, new Uri("https://rpa.example.com:8443/"));

        if (expected is null) Assert.Null(advice);
        else Assert.StartsWith(expected, advice);
        Assert.DoesNotContain("-Proxy", advice ?? "", StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_port_nothing_listens_on_is_told_with_the_address_and_what_to_check_and_no_word_of_a_proxy()
    {
        var closed = new TcpListener(IPAddress.Loopback, 0);
        closed.Start();
        var port = ((IPEndPoint)closed.LocalEndpoint).Port;
        closed.Stop();
        var transport = new ControlTransport(new ProxySettings(null, null, new FakeMachine()), null);

        var problem = await ControlReach.CheckAsync(transport, new Uri($"https://127.0.0.1:{port}/"), null, CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.NotNull(problem);
        Assert.Equal($"Nothing took the connection at 127.0.0.1 port {port}: check that RPA Control runs there and that no firewall blocks that port.", problem.Advice);
        Assert.EndsWith($". {problem.Advice}", problem.ToString());
        Assert.DoesNotContain("-Proxy", problem.ToString(), StringComparison.Ordinal);
    }

    private static async Task<ControlRouteException> RefusedAsync(ProxySettings settings, PinnedCa? ca, Uri url)
    {
        using var handler = ControlHttp.Handler(settings, ca);
        using var http = new HttpMessageInvoker(handler);
        return await Assert.ThrowsAsync<ControlRouteException>(() =>
            http.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(url, "/healthz")), CancellationToken.None).WaitAsync(Patience.Limit));
    }

    private static async Task<string?> ReachAsync(ProxySettings settings, PinnedCa? ca, Uri url)
    {
        using var handler = ControlHttp.Handler(settings, ca);
        using var http = new HttpMessageInvoker(handler);
        return await ControlReach.ProblemAsync(http, url, CancellationToken.None).WaitAsync(Patience.Limit);
    }

    // ---- fakes

    private sealed class FakeMachine : IProxyMachine
    {
        public WinHttpProxy? WinHttp { get; set; }
        public bool WinHttpFails { get; set; }
        public string? Pac { get; set; }
        public bool PacFails { get; set; }
        public int WinHttpReads { get; private set; }
        public Uri? PacAsked { get; private set; }
        public Uri? UrlAsked { get; private set; }

        public WinHttpProxy? ReadWinHttp()
        {
            WinHttpReads++;
            if (WinHttpFails) throw new ControlRouteException(ControlRouteProblem.Settings, "The machine's WinHTTP proxy settings could not be read.");
            return WinHttp;
        }

        public string? EvaluatePac(Uri pac, Uri url)
        {
            (PacAsked, UrlAsked) = (pac, url);
            if (PacFails) throw new ControlRouteException(ControlRouteProblem.Settings, $"The PAC file {pac} could not be used.");
            return Pac;
        }
    }
}

/// <summary>A root CA made for a test, and certificates it issues for a host.</summary>
internal sealed class TestCa : IDisposable
{
    private TestCa(X509Certificate2 certificate, ECDsa key) => (Certificate, Key) = (certificate, key);

    public X509Certificate2 Certificate { get; }
    public ECDsa Key { get; }

    public static TestCa Create(string name)
    {
        var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest(name, key, HashAlgorithmName.SHA256);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, true, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.KeyCertSign | X509KeyUsageFlags.CrlSign, true));
        var now = DateTimeOffset.UtcNow;
        using var withKey = request.CreateSelfSigned(now.AddDays(-1), now.AddDays(2));
        return new TestCa(new X509Certificate2(withKey.Export(X509ContentType.Cert)), key);
    }

    /// <summary>A server certificate for host (an IP address) with its private key, as a TLS server takes it.</summary>
    public X509Certificate2 Issue(string host)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest($"CN={host}", key, HashAlgorithmName.SHA256);
        var names = new SubjectAlternativeNameBuilder();
        names.AddIpAddress(IPAddress.Parse(host));
        request.CertificateExtensions.Add(names.Build());
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, true));
        var usages = new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") };
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(usages, false));
        var now = DateTimeOffset.UtcNow;
        using var issuer = new X509Certificate2(Certificate.Export(X509ContentType.Cert)).CopyWithPrivateKey(Key);
        using var issued = request.Create(issuer, now.AddDays(-1), now.AddDays(1), RandomNumberGenerator.GetBytes(16));
        using var withKey = issued.CopyWithPrivateKey(key);
        // Through a PFX: a TLS server on Windows needs a key it can find again.
        return new X509Certificate2(withKey.Export(X509ContentType.Pfx));
    }

    public void Dispose()
    {
        Certificate.Dispose();
        Key.Dispose();
    }
}

/// <summary>A TLS server on 127.0.0.1 with a certificate of a test CA, giving each request the same answer and closing:
/// by default RPA Control's refusal of a call without a credential (Http.ControlRefusal).</summary>
internal sealed class TlsServer : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly X509Certificate2 _certificate;
    private readonly byte[] _answer;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _serving;
    private int _requests;

    private TlsServer(TestCa ca, string answer)
    {
        _answer = Encoding.UTF8.GetBytes(answer);
        _certificate = ca.Issue("127.0.0.1");
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        Url = new Uri($"https://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}/");
        _serving = ServeAsync();
    }

    public Uri Url { get; }
    public int Requests => Volatile.Read(ref _requests);

    /// <summary>The headers of the last request, as received inside TLS.</summary>
    public string Headers { get; private set; } = "";

    public static TlsServer Start(TestCa ca, string? answer = null) => new(ca, answer ?? Http.ControlRefusal);

    private async Task ServeAsync()
    {
        while (!_stop.IsCancellationRequested)
        {
            TcpClient client;
            try
            {
                client = await _listener.AcceptTcpClientAsync(_stop.Token);
            }
            catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or SocketException)
            {
                return;
            }
            _ = ServeOneAsync(client);
        }
    }

    private async Task ServeOneAsync(TcpClient client)
    {
        using (client)
        {
            try
            {
                await using var tls = new SslStream(client.GetStream());
                await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = _certificate }, _stop.Token);
                Headers = await Http.ReadHeadAsync(tls, _stop.Token);
                Interlocked.Increment(ref _requests);
                await tls.WriteAsync(_answer, _stop.Token);
                await tls.FlushAsync(_stop.Token);
            }
            catch (Exception e) when (e is IOException or System.Security.Authentication.AuthenticationException or OperationCanceledException or ObjectDisposedException)
            {
                // The client refused the certificate, or went away.
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        _listener.Stop();
        await _serving.WaitAsync(Patience.Limit);
        _certificate.Dispose();
    }
}

/// <summary>A forward proxy on 127.0.0.1 that takes CONNECT only. With credential it answers 407 (Basic) until the
/// request carries that user name and password; with refuseWith it answers that status; with inspectWith it does not
/// tunnel but answers TLS itself with a certificate of that CA for 127.0.0.1, as a TLS-inspecting proxy does, and passes
/// on RPA Control's refusal (Http.ControlRefusal).</summary>
internal sealed class ForwardProxy : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly (string User, string Password)? _credential;
    private readonly int? _refuseWith;
    private readonly X509Certificate2? _inspect;
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _serving;
    private int _tunnels;
    private int _authorizations;

    private ForwardProxy((string, string)? credential, int? refuseWith, TestCa? inspectWith)
    {
        _credential = credential;
        _refuseWith = refuseWith;
        _inspect = inspectWith?.Issue("127.0.0.1");
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        Address = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}";
        _serving = ServeAsync();
    }

    public string Address { get; }
    public int Tunnels => Volatile.Read(ref _tunnels);
    public int Authorizations => Volatile.Read(ref _authorizations);

    public static ForwardProxy Start((string User, string Password)? credential, int? refuseWith = null, TestCa? inspectWith = null) =>
        new(credential, refuseWith, inspectWith);

    private async Task ServeAsync()
    {
        while (!_stop.IsCancellationRequested)
        {
            TcpClient client;
            try
            {
                client = await _listener.AcceptTcpClientAsync(_stop.Token);
            }
            catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or SocketException)
            {
                return;
            }
            _ = ServeOneAsync(client);
        }
    }

    private async Task ServeOneAsync(TcpClient client)
    {
        using (client)
        {
            try
            {
                var stream = client.GetStream();
                var head = await Http.ReadHeadAsync(stream, _stop.Token);
                var lines = head.Split("\r\n");
                var target = lines[0].Split(' ');
                if (target[0] != "CONNECT")
                {
                    await Answer(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    return;
                }
                if (_refuseWith is { } status)
                {
                    await Answer(stream, $"HTTP/1.1 {status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    return;
                }
                if (_credential is { } c)
                {
                    var given = lines.FirstOrDefault(l => l.StartsWith("Proxy-Authorization:", StringComparison.OrdinalIgnoreCase));
                    if (given is not null) Interlocked.Increment(ref _authorizations);
                    var expected = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes($"{c.User}:{c.Password}"));
                    if (given?["Proxy-Authorization:".Length..].Trim() != expected)
                    {
                        await Answer(stream, "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"test\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        return;
                    }
                }
                Interlocked.Increment(ref _tunnels);
                await Answer(stream, "HTTP/1.1 200 Connection established\r\n\r\n");
                if (_inspect is not null)
                {
                    await using var tls = new SslStream(stream);
                    await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = _inspect }, _stop.Token);
                    await Http.ReadHeadAsync(tls, _stop.Token);
                    await tls.WriteAsync(Encoding.UTF8.GetBytes(Http.ControlRefusal), _stop.Token);
                    return;
                }
                var hostPort = target[1].Split(':');
                using var upstream = new TcpClient();
                await upstream.ConnectAsync(hostPort[0], int.Parse(hostPort[1], CultureInfo.InvariantCulture), _stop.Token);
                var up = upstream.GetStream();
                await Task.WhenAny(stream.CopyToAsync(up, _stop.Token), up.CopyToAsync(stream, _stop.Token));
            }
            catch (Exception e) when (e is IOException or System.Security.Authentication.AuthenticationException or OperationCanceledException or ObjectDisposedException or SocketException)
            {
            }
        }
    }

    private async Task Answer(Stream stream, string text)
    {
        await stream.WriteAsync(Encoding.ASCII.GetBytes(text), _stop.Token);
        await stream.FlushAsync(_stop.Token);
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        _listener.Stop();
        await _serving.WaitAsync(Patience.Limit);
        _inspect?.Dispose();
    }
}

internal static class Http
{
    /// <summary>What RPA Control answers to /healthz without its health token: 401 with its error body, code
    /// unauthorized.</summary>
    public static readonly string ControlRefusal = Answer(401, "{\"error\":\"unauthorized\",\"message\":\"This call needs a credential.\"}", "WWW-Authenticate: Bearer\r\n");

    /// <summary>An HTTP answer with status and a JSON body, closing the connection; without length no Content-Length, so
    /// the body ends where the connection does.</summary>
    public static string Answer(int status, string body, string headers = "", bool length = true)
    {
        var reason = status switch
        {
            200 => "OK",
            401 => "Unauthorized",
            _ => "Answer",
        };
        var contentLength = length ? "Content-Length: " + Encoding.UTF8.GetByteCount(body).ToString(CultureInfo.InvariantCulture) + "\r\n" : "";
        return "HTTP/1.1 " + status.ToString(CultureInfo.InvariantCulture) + " " + reason + "\r\nContent-Type: application/json; charset=utf-8\r\n" +
            headers + contentLength + "Connection: close\r\n\r\n" + body;
    }

    /// <summary>A request's head up to the empty line, at most 16 KiB.</summary>
    public static async Task<string> ReadHeadAsync(Stream stream, CancellationToken ct)
    {
        var head = new List<byte>();
        var one = new byte[1];
        while (head.Count < 4 || head[^4] != '\r' || head[^3] != '\n' || head[^2] != '\r' || head[^1] != '\n')
        {
            if (head.Count > 16 * 1024 || await stream.ReadAsync(one, ct) == 0) throw new IOException("the request's head ended early");
            head.Add(one[0]);
        }
        return Encoding.ASCII.GetString(head.ToArray(), 0, head.Count - 4);
    }
}

/// <summary>The WinHTTP and DPAPI calls (Rpa.Supervisor's WindowsProxy and MachineSecret, compiled into this project).</summary>
[Trait("Category", "Windows")]
[SupportedOSPlatform("windows")]
public sealed class ProxySettingsWindowsTests
{
    [WindowsFact]
    public void The_proxy_credential_is_kept_under_DPAPI_in_machine_scope_and_never_in_clear()
    {
        const string password = "pr0xy secret; with spaces";
        var credential = ProxyCredential.Of(@"CORP\rpa-proxy", password);

        var stored = MachineSecret.Protect(credential.ToBytes());

        Assert.DoesNotContain(password, stored);
        Assert.DoesNotContain(password, Encoding.UTF8.GetString(Convert.FromBase64String(stored)));
        Assert.DoesNotContain("rpa-proxy", Encoding.UTF8.GetString(Convert.FromBase64String(stored)));
        var back = ProxyCredential.FromBytes(MachineSecret.Unprotect(stored));
        Assert.Equal(@"CORP\rpa-proxy", back.User);
        Assert.Equal(password, back.ToNetworkCredential().Password);
        var e = Assert.Throws<InvalidDataException>(() => MachineSecret.Unprotect(Convert.ToBase64String(RandomNumberGenerator.GetBytes(64))));
        Assert.Contains("give it again with rpa set-route", e.Message);
    }

    [WindowsFact]
    public void The_machine_s_WinHTTP_settings_are_read()
    {
        // The hosted runner's settings, whatever they are: read without an error, and a list ProxyLists can use.
        var winHttp = new WindowsProxy().ReadWinHttp();
        if (winHttp is not null) Assert.False(string.IsNullOrWhiteSpace(winHttp.Proxy));
    }

    [WindowsFact]
    public async Task A_PAC_file_is_fetched_and_run_by_WinHTTP()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        using var stop = new CancellationTokenSource();
        var serving = Task.Run(async () =>
        {
            while (!stop.IsCancellationRequested)
            {
                using var client = await listener.AcceptTcpClientAsync(stop.Token);
                var stream = client.GetStream();
                var head = await Http.ReadHeadAsync(stream, stop.Token);
                var script = head.StartsWith("GET /direct.pac", StringComparison.Ordinal)
                    ? "function FindProxyForURL(url, host) { return \"DIRECT\"; }"
                    : "function FindProxyForURL(url, host) { if (host == \"rpa.example.com\") return \"PROXY 127.0.0.9:3128; DIRECT\"; return \"DIRECT\"; }";
                var body = Encoding.ASCII.GetBytes(script);
                await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: application/x-ns-proxy-autoconfig\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"), stop.Token);
                await stream.WriteAsync(body, stop.Token);
            }
        });
        try
        {
            var windows = new WindowsProxy();
            var list = await Task.Run(() => windows.EvaluatePac(new Uri($"http://127.0.0.1:{port}/proxy.pac"), new Uri("wss://rpa.example.com/v1/machine"))).WaitAsync(TimeSpan.FromSeconds(60));
            Assert.Equal(new Uri("http://127.0.0.9:3128"), ProxyLists.Pick(list, new Uri("https://rpa.example.com/")));
            Assert.Null(await Task.Run(() => windows.EvaluatePac(new Uri($"http://127.0.0.1:{port}/direct.pac"), new Uri("https://rpa.example.com/"))).WaitAsync(TimeSpan.FromSeconds(60)));

            listener.Stop();
            var e = Assert.Throws<ControlRouteException>(() => windows.EvaluatePac(new Uri($"http://127.0.0.1:{port}/gone.pac?token=s3cr3tq"), new Uri("https://rpa.example.com/")));
            Assert.Contains($"The PAC file http://127.0.0.1:{port}/gone.pac set for this machine could not be used", e.Message);
            Assert.DoesNotContain("s3cr3tq", e.Message);
        }
        finally
        {
            stop.Cancel();
            listener.Stop();
            try
            {
                await serving.WaitAsync(Patience.Limit);
            }
            catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or SocketException)
            {
            }
        }
    }
}
