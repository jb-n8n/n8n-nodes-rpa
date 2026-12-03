using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// The CA certificate given at enrollment (-ControlCa, connection.json's ca). With it, RPA Control's certificate is
/// accepted only when its chain ends in one of these certificates: the Windows trust store is not used at all, so a
/// TLS-inspecting proxy's certificate, or one of any other authority the machine trusts, is refused. Its name is checked
/// as always. Each certificate must be a root: a CA (basic constraints) that issued itself, and not expired. Kept in
/// connection.json as PEM, where only SYSTEM and Administrators can change it.
/// </summary>
public sealed class PinnedCa
{
    private const int MaxCertificates = 8;
    private const int MaxBytes = 64 * 1024;
    private static readonly Oid ServerAuthentication = new("1.3.6.1.5.5.7.3.1");

    private PinnedCa(X509Certificate2Collection certificates)
    {
        Certificates = certificates;
        var pem = new StringBuilder();
        foreach (var c in certificates) pem.Append(c.ExportCertificatePem()).Append('\n');
        Pem = pem.ToString();
        Fingerprints = string.Join(", ", certificates.Select(c => Convert.ToHexString(c.GetCertHash(HashAlgorithmName.SHA256)).ToLowerInvariant()));
    }

    public X509Certificate2Collection Certificates { get; }

    /// <summary>The certificates as connection.json keeps them.</summary>
    public string Pem { get; }

    /// <summary>The SHA-256 of each certificate, in hex, for messages.</summary>
    public string Fingerprints { get; }

    /// <summary>The certificates in a file's bytes: PEM (one or more CERTIFICATE blocks) or one DER certificate (.cer).
    /// Throws InvalidDataException that says what is wrong. With now, a certificate not valid at that time is refused
    /// too (at enrollment; one that expires later is refused by TLS, with the pinned CA's message).</summary>
    public static PinnedCa FromBytes(byte[] bytes, DateTimeOffset? now)
    {
        if (bytes.Length == 0 || bytes.Length > MaxBytes) throw new InvalidDataException("The CA certificate file is empty or larger than 64 KiB.");
        var text = Encoding.ASCII.GetString(bytes);
        if (text.Contains("-----BEGIN", StringComparison.Ordinal)) return Parse(text, now);
        X509Certificate2 one;
        try
        {
            one = new X509Certificate2(bytes);
        }
        catch (CryptographicException)
        {
            throw new InvalidDataException("The CA certificate file holds no certificate: give the CA's certificate as PEM or DER (.cer).");
        }
        if (one.HasPrivateKey) throw new InvalidDataException("The CA certificate file holds a private key: give the CA's certificate only.");
        return Checked([one], now);
    }

    /// <summary>The certificates in PEM text (CERTIFICATE blocks only). Throws InvalidDataException; with now, also for
    /// a certificate not valid at that time.</summary>
    public static PinnedCa Parse(string pem, DateTimeOffset? now = null)
    {
        if (pem.Contains("PRIVATE KEY", StringComparison.Ordinal)) throw new InvalidDataException("The CA certificate file holds a private key: give the CA's certificate only.");
        var blocks = Regex.Matches(pem, "-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----");
        if (blocks.Count == 0) throw new InvalidDataException("The CA certificate file holds no certificate: give the CA's certificate as PEM or DER (.cer).");
        if (blocks.Count > MaxCertificates) throw new InvalidDataException($"The CA certificate file holds more than {MaxCertificates} certificates.");
        var list = new List<X509Certificate2>();
        foreach (Match block in blocks)
        {
            try
            {
                list.Add(X509Certificate2.CreateFromPem(block.Value));
            }
            catch (Exception e) when (e is CryptographicException or ArgumentException)
            {
                throw new InvalidDataException("A certificate in the CA certificate file cannot be read.");
            }
        }
        return Checked(list, now);
    }

    private static PinnedCa Checked(List<X509Certificate2> list, DateTimeOffset? now)
    {
        foreach (var c in list)
        {
            var subject = c.Subject;
            var isCa = c.Extensions.OfType<X509BasicConstraintsExtension>().Any(b => b.CertificateAuthority);
            if (!isCa || !c.SubjectName.RawData.AsSpan().SequenceEqual(c.IssuerName.RawData))
                throw new InvalidDataException($"The certificate {subject} is not a root CA certificate (a CA that issued itself): give the root at the top of RPA Control's certificate chain.");
            if (now is { } at && (c.NotAfter.ToUniversalTime() < at.UtcDateTime || c.NotBefore.ToUniversalTime() > at.UtcDateTime))
                throw new InvalidDataException($"The CA certificate {subject} is not valid now (valid from {c.NotBefore.ToUniversalTime():yyyy-MM-dd} to {c.NotAfter.ToUniversalTime():yyyy-MM-dd} UTC).");
        }
        return new PinnedCa([.. list]);
    }

    /// <summary>The chain policy TLS checks RPA Control's certificate with: these roots only, for server
    /// authentication, nothing downloaded. Revocation is not checked, as with the Windows trust store before.</summary>
    public X509ChainPolicy ChainPolicy()
    {
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.NoCheck,
            DisableCertificateDownloads = true,
        };
        policy.CustomTrustStore.AddRange(Certificates);
        policy.ApplicationPolicy.Add(ServerAuthentication);
        return policy;
    }
}

/// <summary>
/// The HTTP handler of every connection to RPA Control (the enrollment, the installer's check, the machine leg and the
/// data channels): ControlWebSocketFactory.DefaultHandler's rules (no redirect, cookie or credential of its own, TLS 1.2
/// or 1.3), the route of ProxySettings for each request, and, when a CA was pinned at enrollment, only a certificate
/// that chains to it. Nothing turns the certificate check off. Failures on the way come back as ControlRouteException
/// with a message an operator can act on: the proxy could not be reached, asked for credentials (407) or refused the
/// tunnel, or the certificate did not chain to the pinned CA.
/// </summary>
public static class ControlHttp
{
    /// <param name="routed">Called with each route a request takes (the supervisor logs it when it changes).</param>
    public static HttpMessageHandler Handler(ProxySettings proxy, PinnedCa? ca, Action<ControlRoute>? routed = null)
    {
        var routes = new RouteProxy(proxy.Credential);
        var inner = ControlWebSocketFactory.DefaultHandler();
        inner.UseProxy = true;
        inner.Proxy = routes;
        if (ca is not null) inner.SslOptions.CertificateChainPolicy = ca.ChainPolicy();
        return new RouteHandler(proxy, ca, routes, routed) { InnerHandler = inner };
    }

    /// <summary>
    /// What a proxy on route gets when it asks to sign in (authType: Basic, Digest, NTLM or Negotiate), or null for
    /// nothing: no credential of any kind to a proxy a PAC file fetched over http names, which anyone on the way could
    /// have changed; nothing in Basic, which crosses the network in clear, but to the proxy an administrator gave by its
    /// address; else the credentials given at enrollment, or this machine's account (which .NET never sends in Basic).
    /// </summary>
    internal static NetworkCredential? CredentialFor(ControlRoute route, ProxyCredential? stored, string authType)
    {
        if (route.Proxy is null || !route.CredentialsOffered) return null;
        if (string.Equals(authType, "Basic", StringComparison.OrdinalIgnoreCase) && !route.BasicAllowed) return null;
        return stored?.ToNetworkCredential() ?? CredentialCache.DefaultNetworkCredentials;
    }

    /// <summary>What TLS says to an operator when a pinned CA refused RPA Control's certificate.</summary>
    internal static string PinnedRefusal(PinnedCa ca, Exception e) =>
        $"RPA Control's certificate was refused ({ControlConnector.Explain(e)}): only a certificate that chains to the CA pinned for this machine (SHA-256 {ca.Fingerprints}) is accepted. " +
        "A proxy that inspects TLS shows this machine a certificate of its own: put RPA Control's host on that proxy's bypass list. " +
        "If RPA Control's certificate now comes from another CA, give that CA's certificate with -ControlCa (on a machine that is enrolled, with rpa set-route).";

    // The proxy SocketsHttpHandler asks for each request: the route RouteHandler decided for the request's host just
    // before. A request it decided nothing for (none can come any other way) goes to a host that does not exist, so it
    // fails rather than going directly. It never throws: SocketsHttpHandler would take a throw as "no proxy". Its
    // credentials answer a proxy that asks by the route that named it (CredentialFor), and nothing to any other.
    private sealed class RouteProxy(ProxyCredential? stored) : IWebProxy, ICredentials
    {
        private static readonly Uri Nowhere = new("http://rpa-route-undecided.invalid:1");
        private readonly ConcurrentDictionary<string, Uri?> _decided = new();
        private readonly ConcurrentDictionary<string, ControlRoute> _byProxy = new();

        public ICredentials? Credentials
        {
            get => this;
            set => throw new NotSupportedException("the credentials of a route to RPA Control are its own");
        }

        public void Decide(Uri url, ControlRoute route)
        {
            if (route.Proxy is { } proxy) _byProxy[ProxyKey(proxy)] = route;
            _decided[Key(url)] = route.Proxy;
        }

        public Uri? GetProxy(Uri destination) => _decided.TryGetValue(Key(destination), out var proxy) ? proxy : Nowhere;

        public bool IsBypassed(Uri host) => _decided.TryGetValue(Key(host), out var proxy) && proxy is null;

        public NetworkCredential? GetCredential(Uri uri, string authType) =>
            _byProxy.TryGetValue(ProxyKey(uri), out var route) ? CredentialFor(route, stored, authType) : null;

        private static string Key(Uri url) => $"{(url.Scheme is "https" or "wss" ? "https" : "http")}://{url.IdnHost}:{url.Port}";

        private static string ProxyKey(Uri proxy) => $"{proxy.IdnHost}:{proxy.Port}".ToLowerInvariant();
    }

    private sealed class RouteHandler(ProxySettings settings, PinnedCa? ca, RouteProxy routes, Action<ControlRoute>? routed) : DelegatingHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var url = request.RequestUri ?? throw new ArgumentException("a request without a URL", nameof(request));
            // A PAC file is fetched and run by WinHTTP, which blocks: not on the caller's thread.
            var route = await Task.Run(() => settings.RouteFor(url), cancellationToken);
            routes.Decide(url, route);
            routed?.Invoke(route);
            try
            {
                return await base.SendAsync(request, cancellationToken);
            }
            catch (Exception e) when (Explain(e, route) is { } routeProblem)
            {
                throw routeProblem;
            }
        }

        // The failure as a ControlRouteException when the route or the pinned CA explains it, else null (it goes on as it is).
        private ControlRouteException? Explain(Exception e, ControlRoute route)
        {
            if (e is OperationCanceledException) return null;
            if (ca is not null && Find<AuthenticationException>(e) is not null)
                return new ControlRouteException(ControlRouteProblem.PinnedCa, PinnedRefusal(ca, e), e);
            if (route.Proxy is not { } proxy) return null;
            var where = route switch
            {
                { Source: ProxySource.WinHttp } => $"the machine's WinHTTP proxy {proxy.Authority}",
                { Pac: { } pac } => $"the proxy {proxy.Authority} that the PAC file {InstallProxy.Display(pac)} names",
                _ => $"the proxy {proxy.Authority}",
            };
            if (Find<HttpRequestException>(e) is { } http)
            {
                if (http.HttpRequestError == HttpRequestError.ProxyTunnelError)
                {
                    var status = (int?)http.StatusCode ?? TunnelStatus(http.Message);
                    if (status == 407)
                    {
                        var what = route switch
                        {
                            { CredentialsOffered: false } =>
                                $"{where} asks for sign-in (HTTP 407), and no credential was sent to it: {InstallProxy.ClearTextPacRule}. Give -Proxy the proxy's address, or a PAC file's https:// URL (on a machine that is enrolled, with rpa set-route).",
                            { BasicAllowed: true, WithCredential: true } =>
                                $"{where} did not take the user name and password set for this machine (HTTP 407). Give the right ones with -ProxyCredentialFile or -ProxyCredential (on a machine that is enrolled, with rpa set-route).",
                            { BasicAllowed: true } =>
                                $"{where} asks for a user name and password (HTTP 407), and did not take this machine's account. Give -Proxy and the proxy's credentials (-ProxyCredentialFile or -ProxyCredential; on a machine that is enrolled, with rpa set-route).",
                            _ =>
                                $"{where} asks for sign-in (HTTP 407), and did not take {(route.WithCredential ? "the user name and password set for this machine, which go to it in NTLM, Negotiate or Digest only" : "this machine's account")}. A user name and password go in Basic, in clear, only to a proxy given by its address: give -Proxy http://host:port and the proxy's credentials (-ProxyCredentialFile or -ProxyCredential; on a machine that is enrolled, with rpa set-route).",
                        };
                        return new ControlRouteException(ControlRouteProblem.ProxyAuthentication, what, e);
                    }
                    var refused = status is null ? "refused to open a connection to RPA Control" : $"refused to open a connection to RPA Control (HTTP {status})";
                    return new ControlRouteException(ControlRouteProblem.ProxyRefused,
                        $"{where} {refused}. Check that it lets this machine reach RPA Control's host and port.", e);
                }
                if (http.HttpRequestError is HttpRequestError.ConnectionError or HttpRequestError.NameResolutionError)
                    return new ControlRouteException(ControlRouteProblem.ProxyUnreachable,
                        $"{where} could not be reached ({ControlConnector.Explain(e)}). Check its address and that this machine can reach it.", e);
            }
            return null;
        }

        // The status in .NET's message of a refused tunnel ("... failed with status code '407'."): .NET writes it, no peer.
        private static int? TunnelStatus(string message) =>
            Regex.Match(message, @"status code '([0-9]{3})'") is { Success: true } m ? int.Parse(m.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) : null;

        private static T? Find<T>(Exception e) where T : Exception
        {
            for (var x = (Exception?)e; x is not null; x = x.InnerException)
                if (x is T found) return found;
            return null;
        }
    }
}

/// <summary>Whether RPA Control answers at a URL, as the installer asks before its first step: GET /healthz through the
/// handler the RPA Supervisor will use (its proxy and its certificate rule), within 10 s, nothing else sent.</summary>
public static class ControlReach
{
    public static readonly TimeSpan Limit = TimeSpan.FromSeconds(10);

    /// <summary>Null when /healthz answered 200, else why not, in words a log may show.</summary>
    public static async Task<string?> ProblemAsync(HttpMessageInvoker http, Uri service, CancellationToken ct, TimeProvider? time = null)
    {
        var url = new UriBuilder(new Uri(service, "/healthz")) { Scheme = Uri.UriSchemeHttps, Port = service.Port }.Uri;
        using var limit = new CancellationTokenSource(Limit, time ?? TimeProvider.System);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            using var response = await http.SendAsync(request, linked.Token);
            return response.StatusCode == HttpStatusCode.OK ? null : $"/healthz answered HTTP {(int)response.StatusCode}";
        }
        catch (OperationCanceledException) when (limit.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return $"no answer within {Limit.TotalSeconds:0} s";
        }
        catch (Exception e) when (e is HttpRequestException or IOException or SocketException)
        {
            return ControlConnector.Explain(e);
        }
    }
}

/// <summary>How an enrolled machine reaches RPA Control: its proxy settings and its certificate rule, from the settings
/// in connection.json (the proxy's credentials unprotected by unprotect, DPAPI on Windows).</summary>
public sealed record ControlTransport(ProxySettings Proxy, PinnedCa? Ca)
{
    /// <summary>Throws ControlRouteException for a proxy that is not one, InvalidDataException for a CA or credential
    /// that cannot be read.</summary>
    public static ControlTransport From(ConnectionSettings settings, IProxyMachine machine, Func<string, byte[]> unprotect)
    {
        var proxy = settings.Proxy is null ? null : InstallProxy.Parse(settings.Proxy);
        ProxyCredential? credential = null;
        if (settings.ProxyCredential is not null)
        {
            var bytes = unprotect(settings.ProxyCredential);
            try
            {
                credential = ProxyCredential.FromBytes(bytes);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(bytes);
            }
        }
        return new ControlTransport(new ProxySettings(proxy, credential, machine), settings.Ca is null ? null : PinnedCa.Parse(settings.Ca));
    }

    public HttpMessageHandler Handler(Action<ControlRoute>? routed = null) => ControlHttp.Handler(Proxy, Ca, routed);

    /// <summary>The certificate rule in words, after "RPA Control's certificate".</summary>
    public string DescribeCertificate() => Ca is null
        ? "is checked against the Windows trust store"
        : $"must chain to the CA pinned for this machine (SHA-256 {Ca.Fingerprints}); the Windows trust store is not used";
}

/// <summary>Logs the route a connection to RPA Control takes, once and again each time it changes (a PAC file or the
/// WinHTTP settings can change it), never a credential.</summary>
public sealed class RouteLog(ISupervisorLog log, string audience)
{
    private string? _last;

    public void Routed(ControlRoute route)
    {
        var text = route.Describe();
        if (Interlocked.Exchange(ref _last, text) != text) log.Info($"The connection to RPA Control at {audience} goes {text}.");
    }
}
