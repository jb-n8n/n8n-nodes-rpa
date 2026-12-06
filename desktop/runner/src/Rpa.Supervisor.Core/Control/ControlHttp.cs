using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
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
/// that chains to it. Nothing turns the certificate check off: the check (CertificateCheck) accepts a certificate
/// exactly when .NET found nothing wrong with it, and keeps what it found for the message. Failures on the way come back
/// as ControlRouteException with a message an operator can act on: the proxy could not be reached, asked for
/// credentials (407) or refused the tunnel, or the certificate was refused, for each cause that applies (it is for
/// another name; it does not chain to the pinned CA, or without one to an authority Windows trusts).
/// </summary>
public static class ControlHttp
{
    /// <param name="routed">Called with each route a request takes (the supervisor logs it when it changes).</param>
    public static HttpMessageHandler Handler(ProxySettings proxy, PinnedCa? ca, Action<ControlRoute>? routed = null)
    {
        var routes = new RouteProxy(proxy.Credential);
        var certificates = new CertificateCheck();
        var inner = ControlWebSocketFactory.DefaultHandler();
        inner.UseProxy = true;
        inner.Proxy = routes;
        if (ca is not null) inner.SslOptions.CertificateChainPolicy = ca.ChainPolicy();
        inner.SslOptions.RemoteCertificateValidationCallback = certificates.Check;
        return new RouteHandler(proxy, ca, routes, certificates, routed) { InnerHandler = inner };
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

    /// <summary>What TLS says to an operator when RPA Control's certificate was refused, from what the check found
    /// (errors, never the text of an exception; found says it in .NET's names), for each cause that applies, and what to
    /// do about each: it is not for host; it does not chain to the pinned CA (ca), or without one the Windows trust store
    /// does not accept its chain. The pinned CA and a proxy that inspects TLS are named only when the chain is a cause.
    /// </summary>
    internal static string CertificateRefusal(PinnedCa? ca, string host, SslPolicyErrors errors, string found)
    {
        var name = errors.HasFlag(SslPolicyErrors.RemoteCertificateNameMismatch);
        var chain = ChainRefused(errors);
        var causes = new List<string>();
        if (name) causes.Add($"it is not for {host}");
        if (chain) causes.Add(ca is null
            ? "the Windows trust store does not accept its chain"
            : $"only a certificate that chains to the CA pinned for this machine (SHA-256 {ca.Fingerprints}) is accepted");
        var text = new StringBuilder($"RPA Control's certificate was refused ({found}): {string.Join(", and ", causes)}.");
        if (name) text.Append($" Use a name it is for in RPA Control's address, or give RPA Control a certificate for {host}.");
        if (chain)
        {
            text.Append(" A proxy that inspects TLS shows this machine a certificate of its own: put RPA Control's host on that proxy's bypass list.");
            text.Append(ca is null
                ? " If RPA Control's certificate comes from your own CA, give that CA's certificate with -ControlCa (on a machine that is enrolled, with rpa set-route)."
                : " If RPA Control's certificate now comes from another CA, give that CA's certificate with -ControlCa (on a machine that is enrolled, with rpa set-route).");
        }
        return text.ToString();
    }

    // Whether the chain is a cause: anything the check found besides the name (no certificate counts as one).
    private static bool ChainRefused(SslPolicyErrors errors) => (errors & ~SslPolicyErrors.RemoteCertificateNameMismatch) != SslPolicyErrors.None;

    /// <summary>The check of RPA Control's certificate in TLS. It accepts a certificate exactly when .NET found nothing
    /// wrong with it (with the pinned CA's chain policy, when one is pinned), as TLS does without a check of its own, and
    /// keeps what it found wrong with the last certificate it refused for each host (under "" when TLS names no host),
    /// for the message (CertificateRefusal).
    /// </summary>
    private sealed class CertificateCheck
    {
        private readonly ConcurrentDictionary<string, Refusal> _refused = new(StringComparer.OrdinalIgnoreCase);

        public bool Check(object sender, X509Certificate? certificate, X509Chain? chain, SslPolicyErrors errors)
        {
            var key = sender is SslStream { TargetHostName: { Length: > 0 } host } ? Key(host) : "";
            if (errors == SslPolicyErrors.None)
            {
                _refused.TryRemove(key, out _);
                return true;
            }
            // In .NET's names: the errors, and what the chain's check found (UntrustedRoot, NotTimeValid, ...).
            var statuses = (chain?.ChainStatus ?? Array.Empty<X509ChainStatus>()).Select(s => s.Status).Where(s => s != X509ChainStatusFlags.NoError)
                .Select(s => s.ToString()).Distinct().ToArray();
            _refused[key] = new Refusal(errors, statuses.Length > 0 ? $"{errors}: {string.Join(", ", statuses)}" : errors.ToString());
            return false;
        }

        /// <summary>What was wrong with the certificate of url's host the check refused last, or null when it refused
        /// none since it last accepted one (TLS then failed before any certificate was checked).</summary>
        public Refusal? Refused(Uri url) =>
            _refused.TryGetValue(Key(url.IdnHost), out var refusal) || _refused.TryGetValue("", out refusal) ? refusal : null;

        private static string Key(string host) => host.Trim('[', ']').TrimEnd('.');
    }

    // What the check found wrong with a certificate it refused: the errors, and the same in words for the message.
    private sealed record Refusal(SslPolicyErrors Errors, string Found);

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

    private sealed class RouteHandler(ProxySettings settings, PinnedCa? ca, RouteProxy routes, CertificateCheck certificates, Action<ControlRoute>? routed) : DelegatingHandler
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
            catch (Exception e) when (Explain(e, url, route) is { } routeProblem)
            {
                throw routeProblem;
            }
        }

        // The failure as a ControlRouteException when the route or the certificate check explains it, else null (it goes
        // on as it is).
        private ControlRouteException? Explain(Exception e, Uri url, ControlRoute route)
        {
            if (e is OperationCanceledException) return null;
            // TLS refused RPA Control's certificate: why, from what the check found. A TLS failure the check found
            // nothing for is the pinned CA's, as before, when one is pinned (TLS refuses any other chain), and goes on as
            // it is without one.
            if (Find<AuthenticationException>(e) is not null
                && (certificates.Refused(url) ?? (ca is not null ? new Refusal(SslPolicyErrors.RemoteCertificateChainErrors, ControlConnector.Explain(e)) : null)) is { } refusal)
                return new ControlRouteException(ca is not null && ChainRefused(refusal.Errors) ? ControlRouteProblem.PinnedCa : ControlRouteProblem.Certificate,
                    CertificateRefusal(ca, url.Host, refusal.Errors, refusal.Found), e);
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

/// <summary>Why RPA Control did not answer (Reason, in words a log may show) and what to do about it for that kind of
/// failure and the route the request took (Advice; none when Reason says it already, as the messages of
/// ControlRouteException do).</summary>
public sealed record ReachProblem(string Reason, string? Advice)
{
    /// <summary>Both as one text.</summary>
    public override string ToString() => Advice is null ? Reason : $"{Reason.TrimEnd('.')}. {Advice}";
}

/// <summary>Whether RPA Control answers at a URL, as the installer asks before its first step: GET /healthz through the
/// handler the RPA Supervisor will use (its proxy and its certificate rule), within 10 s, with no credential and nothing
/// else sent. A machine never has RPA Control's health token, so RPA Control refuses the call: it answers through this
/// route when TLS took its certificate by the route's rule and the answer is 401 with RPA Control's error body, code
/// unauthorized. Any other answer, a 200 too, is something else at that address. At most MaxBodyBytes of the body are
/// read, and the body is never shown.</summary>
public static class ControlReach
{
    public static readonly TimeSpan Limit = TimeSpan.FromSeconds(10);

    /// <summary>The most of an answer's body that is read: RPA Control's refusal is far shorter, and a longer body is not
    /// RPA Control's.</summary>
    internal const int MaxBodyBytes = 8 * 1024;

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    /// <summary>The kind of a failure, from the exceptions .NET threw, never from their messages.</summary>
    internal enum Failure
    {
        /// <summary>A ControlRouteException: its message says what to do (a proxy, a certificate).</summary>
        Explained,
        /// <summary>The name has no address.</summary>
        Name,
        /// <summary>Nothing took the connection (refused, unreachable).</summary>
        Connection,
        /// <summary>No answer within Limit.</summary>
        Timeout,
        /// <summary>Something answered /healthz, and not with RPA Control's refusal.</summary>
        Answer,
        Other,
    }

    /// <summary>Null when RPA Control answered /healthz (its refusal), else why not, in words a log may show.</summary>
    public static async Task<string?> ProblemAsync(HttpMessageInvoker http, Uri service, CancellationToken ct, TimeProvider? time = null) =>
        (await FailureAsync(http, service, ct, time))?.Reason;

    /// <summary>Null when RPA Control answered /healthz (its refusal) by transport's route and certificate rule, else why
    /// not and what to do (Advice) for the route the request took. routed is called with each route a request takes.</summary>
    public static async Task<ReachProblem?> CheckAsync(ControlTransport transport, Uri service, Action<ControlRoute>? routed, CancellationToken ct, TimeProvider? time = null)
    {
        ControlRoute? taken = null;
        using var handler = transport.Handler(route =>
        {
            taken = route;
            routed?.Invoke(route);
        });
        using var http = new HttpMessageInvoker(handler);
        if (await FailureAsync(http, service, ct, time) is not { } failure) return null;
        return new ReachProblem(failure.Reason, Advice(failure.Kind, taken, service));
    }

    /// <summary>What to do about a failure of kind for RPA Control at service, by the route the request took (taken; null
    /// when none was decided): direct, or through a proxy (given for this machine, or the machine's WinHTTP proxy). Null
    /// for a failure whose reason says it (Explained).</summary>
    internal static string? Advice(Failure kind, ControlRoute? taken, Uri service)
    {
        if (kind == Failure.Explained) return null;
        var at = $"{service.Host} port {service.Port}";
        if (kind == Failure.Answer) return $"Check that {at} is RPA Control's address, and that RPA Control has started.";
        if (taken is { Proxy: not null }) return $"The connection went {taken.Describe()}: check that this proxy lets this machine reach {at}.";
        // Directly: say so when the WinHTTP settings or the PAC file sent it that way.
        var how = taken is { Source: not ProxySource.Direct } ? $" The connection went {taken.Describe()}." : "";
        return kind switch
        {
            Failure.Name => $"This machine's DNS does not know {service.Host}: check the name, or add it to DNS or to this machine's hosts file.{how}",
            Failure.Connection => $"Nothing took the connection at {at}: check that RPA Control runs there and that no firewall blocks that port.{how}",
            Failure.Timeout => $"Check that RPA Control runs at {at} and that no firewall drops that port.{how}",
            _ => $"Check the name, and that this machine can reach {at}.{how}",
        };
    }

    private sealed record Attempt(Failure Kind, string Reason);

    private static async Task<Attempt?> FailureAsync(HttpMessageInvoker http, Uri service, CancellationToken ct, TimeProvider? time)
    {
        var url = new UriBuilder(new Uri(service, "/healthz")) { Scheme = Uri.UriSchemeHttps, Port = service.Port }.Uri;
        using var limit = new CancellationTokenSource(Limit, time ?? TimeProvider.System);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, url);
            using var response = await http.SendAsync(request, linked.Token);
            var status = (int)response.StatusCode;
            if (response.StatusCode is not (HttpStatusCode.Unauthorized or HttpStatusCode.OK))
                return new Attempt(Failure.Answer, $"/healthz answered HTTP {status}");
            if (response.StatusCode == HttpStatusCode.Unauthorized && await IsRefusalAsync(response.Content, linked.Token)) return null;
            return new Attempt(Failure.Answer, $"RPA Control did not answer at this address: something else answered /healthz (HTTP {status})");
        }
        catch (OperationCanceledException) when (limit.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return new Attempt(Failure.Timeout, $"no answer within {Limit.TotalSeconds:0} s");
        }
        catch (Exception e) when (e is HttpRequestException or IOException or SocketException)
        {
            return new Attempt(KindOf(e), ControlConnector.Explain(e));
        }
    }

    // Whether content is RPA Control's refusal of a call without a credential: its error body (as the protocol's error
    // answer) with the code unauthorized, in at most MaxBodyBytes. A longer body, or one that does not parse, is not.
    // The body is never shown. A body that breaks off throws, as the request would.
    private static async Task<bool> IsRefusalAsync(HttpContent content, CancellationToken ct)
    {
        if (content.Headers.ContentLength > MaxBodyBytes) return false;
        await using var stream = await content.ReadAsStreamAsync(ct);
        var buffer = new byte[MaxBodyBytes + 1];
        var read = 0;
        int n;
        while (read < buffer.Length && (n = await stream.ReadAsync(buffer.AsMemory(read), ct)) > 0) read += n;
        if (read > MaxBodyBytes) return false;
        try
        {
            return ControlMessages.ParseErrorAnswer(StrictUtf8.GetString(buffer, 0, read)).Error == ControlErrors.Unauthorized;
        }
        catch (Exception e) when (e is ControlProtocolException or DecoderFallbackException)
        {
            return false;
        }
    }

    /// <summary>The kind of e: by its types and the operating system's error code under it, never by a message.</summary>
    internal static Failure KindOf(Exception e)
    {
        if (ControlRouteException.In(e) is not null) return Failure.Explained;
        for (var x = (Exception?)e; x is not null; x = x.InnerException)
        {
            if (x is SocketException socket)
                return socket.SocketErrorCode switch
                {
                    SocketError.HostNotFound or SocketError.NoData or SocketError.TryAgain => Failure.Name,
                    SocketError.ConnectionRefused or SocketError.TimedOut or SocketError.HostUnreachable or SocketError.NetworkUnreachable
                        or SocketError.HostDown or SocketError.NetworkDown => Failure.Connection,
                    _ => Failure.Other,
                };
        }
        for (var x = (Exception?)e; x is not null; x = x.InnerException)
        {
            if (x is HttpRequestException http)
                return http.HttpRequestError switch
                {
                    HttpRequestError.NameResolutionError => Failure.Name,
                    HttpRequestError.ConnectionError => Failure.Connection,
                    _ => Failure.Other,
                };
        }
        return Failure.Other;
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
