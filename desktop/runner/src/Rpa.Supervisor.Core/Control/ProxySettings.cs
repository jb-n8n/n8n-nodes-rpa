using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Rpa.Supervisor.Core.Control;

/// <summary>Why a connection to RPA Control could not be routed or was refused on its way: a proxy setting that cannot
/// be used, a proxy that asked for credentials or refused the tunnel, or a certificate TLS refused (for another name, or
/// not chaining to the CA pinned at enrollment or to one Windows trusts). Its message is written here, never by a proxy, a PAC file or a peer, and holds no credential,
/// so a log may show it whole (ControlConnector.Describe does).</summary>
public sealed class ControlRouteException(ControlRouteProblem problem, string message, Exception? inner = null) : IOException(message, inner)
{
    public ControlRouteProblem Problem { get; } = problem;

    /// <summary>The first ControlRouteException in e and the exceptions inside it, or null.</summary>
    public static ControlRouteException? In(Exception? e)
    {
        for (var x = e; x is not null; x = x.InnerException)
            if (x is ControlRouteException r) return r;
        return null;
    }
}

public enum ControlRouteProblem
{
    /// <summary>The proxy given at enrollment, its PAC file or the machine's WinHTTP settings cannot be used.</summary>
    Settings,
    /// <summary>The proxy itself could not be reached.</summary>
    ProxyUnreachable,
    /// <summary>The proxy answered 407: it wants credentials, or did not take the ones it was given.</summary>
    ProxyAuthentication,
    /// <summary>The proxy refused to open the tunnel with another status.</summary>
    ProxyRefused,
    /// <summary>RPA Control's certificate does not chain to the CA pinned at enrollment (and may be for another name too).</summary>
    PinnedCa,
    /// <summary>RPA Control's certificate was refused for another cause: it is for another name, or, with no CA pinned,
    /// the Windows trust store does not accept its chain.</summary>
    Certificate,
}

/// <summary>Where the route to RPA Control comes from, in the order it is looked for.</summary>
public enum ProxySource
{
    /// <summary>No proxy: none was given at enrollment and the machine's WinHTTP settings name none.</summary>
    Direct,
    /// <summary>The proxy given at enrollment (-Proxy): an address, or a PAC file.</summary>
    Install,
    /// <summary>The machine's WinHTTP proxy (netsh winhttp show proxy).</summary>
    WinHttp,
}

/// <summary>The proxy given at enrollment (-Proxy, connection.json's proxy): Address (an http:// proxy, the host and port
/// only) or Pac (the URL of a PAC file, which has a path), never both. A user name or password in it is refused: the
/// credentials are given apart from it (ProxyCredential) and kept under DPAPI.</summary>
public sealed record InstallProxy(Uri? Address, Uri? Pac)
{
    private const int MaxLength = 2048;

    /// <summary>The text as given (an address such as http://proxy.example.com:3128 or proxy.example.com:3128, or a PAC
    /// URL such as http://wpad.example.com/proxy.pac). Throws ControlRouteException with a message that does not repeat
    /// the text (it could hold a password).</summary>
    public static InstallProxy Parse(string text)
    {
        text = text.Trim();
        if (text.Length == 0 || text.Length > MaxLength || text.Any(char.IsControl)) throw Wrong();
        var full = text.Contains("://", StringComparison.Ordinal) ? text : $"http://{text}";
        if (!Uri.TryCreate(full, UriKind.Absolute, out var uri) || uri.HostNameType == UriHostNameType.Unknown || uri.Host.Length == 0) throw Wrong();
        if (uri.UserInfo.Length > 0)
            throw new ControlRouteException(ControlRouteProblem.Settings,
                "A proxy given with a user name or password in it is refused: give the address alone, and the credentials with -ProxyCredentialFile or -ProxyCredential.");
        if (uri.Fragment.Length > 0) throw Wrong();
        if (uri.AbsolutePath != "/")
        {
            if (uri.Scheme is not ("http" or "https")) throw Wrong();
            return new InstallProxy(null, uri);
        }
        if (uri.Scheme != "http")
            throw new ControlRouteException(ControlRouteProblem.Settings,
                "The proxy's address starts with http:// (the connection to RPA Control inside it is TLS all the same). A PAC file is given by its URL, such as http://wpad.example.com/proxy.pac.");
        if (uri.Query.Length > 0) throw Wrong();
        return new InstallProxy(new Uri($"http://{uri.Authority}"), null);
    }

    /// <summary>The text connection.json keeps, a PAC URL with its query: never for a message or a log (ToString).</summary>
    public string Stored => (Address ?? Pac)!.AbsoluteUri;

    /// <summary>Whether a PAC file is fetched over plain http, which anyone on the way could change: no credential of any
    /// kind goes to the proxy it names, and none with the fetch.</summary>
    public bool IsClearTextPac => Pac is { Scheme: "http" };

    /// <summary>A URL as messages, logs and rpa status show it: scheme, host, port and path, never a query (a PAC URL's
    /// query can hold a secret).</summary>
    public static string Display(Uri url) => $"{url.Scheme}://{url.Authority}{url.AbsolutePath}";

    public override string ToString() => Display((Address ?? Pac)!);

    /// <summary>Why credentials do not go with a PAC file fetched over http: the same words for the refusal at
    /// enrollment and for a 407 of the proxy it names.</summary>
    public const string ClearTextPacRule =
        "credentials are sent only to a proxy given by its address (-Proxy http://host:port) or named by a PAC file fetched over https://, because a PAC file fetched over http:// can be changed on the way to name another proxy";

    private static ControlRouteException Wrong() => new(ControlRouteProblem.Settings,
        "The proxy is not one: give its address, such as http://proxy.example.com:3128, or the URL of its PAC file, such as http://wpad.example.com/proxy.pac.");
}

/// <summary>The user name and password for the proxy given at enrollment. They are never shown: ToString says only that
/// there is one, and no message here repeats them. Bytes is the form DPAPI protects (machine scope) for
/// connection.json's proxyCredential.</summary>
public sealed class ProxyCredential
{
    private const int MaxLength = 512;
    private readonly string _password;

    private ProxyCredential(string user, string password)
    {
        User = user;
        _password = password;
    }

    /// <summary>As given: DOMAIN\name, name@domain or name.</summary>
    public string User { get; }

    /// <summary>The user name (DOMAIN\name or name@domain as given) and the password: neither empty, longer than 512
    /// characters or holding a control character such as a line break. The user name is taken without spaces around
    /// it, the password as it is. Throws ControlRouteException that says which is wrong, never what it is.</summary>
    public static ProxyCredential Of(string user, string password)
    {
        user = user.Trim();
        if (user.Length == 0 || user.Length > MaxLength || user.Any(char.IsControl))
            throw new ControlRouteException(ControlRouteProblem.Settings, "The proxy's user name is empty, too long or holds a control character.");
        if (password.Length == 0 || password.Length > MaxLength || password.Any(char.IsControl))
            throw new ControlRouteException(ControlRouteProblem.Settings, "The proxy's password is empty, too long or holds a control character.");
        return new ProxyCredential(user, password);
    }

    /// <summary>The credential offered to the proxy when it asks (Basic, Digest, NTLM or Negotiate).</summary>
    public NetworkCredential ToNetworkCredential()
    {
        var slash = User.IndexOf('\\');
        return slash > 0 ? new NetworkCredential(User[(slash + 1)..], _password, User[..slash]) : new NetworkCredential(User, _password);
    }

    /// <summary>The credential as the bytes DPAPI protects.</summary>
    public byte[] ToBytes() => Encoding.UTF8.GetBytes(new JsonObject { ["user"] = User, ["password"] = _password }.ToJsonString());

    /// <summary>The credential from the bytes ToBytes made. Throws InvalidDataException without any of them.</summary>
    public static ProxyCredential FromBytes(byte[] bytes)
    {
        try
        {
            if (JsonNode.Parse(Encoding.UTF8.GetString(bytes)) is JsonObject o && (string?)o["user"] is { } user && (string?)o["password"] is { } password)
                return Of(user, password);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or ControlRouteException)
        {
        }
        throw new InvalidDataException("The proxy credential kept for this machine is not one.");
    }

    public override string ToString() => "a proxy credential (not shown)";
}

/// <summary>The machine's WinHTTP proxy (netsh winhttp show proxy): its list and its bypass list as WinHTTP keeps them.</summary>
public sealed record WinHttpProxy(string Proxy, string? Bypass);

/// <summary>What Windows answers about proxies: the machine's WinHTTP settings and a PAC file's answer
/// (Rpa.Supervisor's WindowsProxy; a fake in the tests).</summary>
public interface IProxyMachine
{
    /// <summary>The machine's WinHTTP proxy, or null when it names none. Throws ControlRouteException when it cannot be
    /// read.</summary>
    WinHttpProxy? ReadWinHttp();

    /// <summary>The proxy list the PAC file gives for url (host:port, separated by ;), or null for DIRECT. Throws
    /// ControlRouteException when the PAC file cannot be fetched or run.</summary>
    string? EvaluatePac(Uri pac, Uri url);
}

/// <summary>The route a connection to url takes: Proxy (http://host:port) or none (direct), and where that comes from.
/// Pac is the PAC file that decided, when there was one. CredentialsOffered says whether any credential goes to that
/// proxy when it asks (none to one a PAC file fetched over http names); BasicAllowed whether one may go in Basic, in
/// clear on the way to the proxy (only to the proxy an administrator gave by its address).</summary>
public sealed record ControlRoute(ProxySource Source, Uri? Proxy, Uri? Pac, bool WithCredential, bool CredentialsOffered = true)
{
    public bool BasicAllowed => Source == ProxySource.Install && Pac is null;

    public override string ToString() => Describe();

    /// <summary>The route in words, after "goes": never a credential.</summary>
    public string Describe() => (Source, Proxy, Pac) switch
    {
        (ProxySource.Direct, _, _) => "directly: no proxy is set for this machine, and the machine's WinHTTP settings name none",
        (ProxySource.Install, null, { } pac) => $"directly, as the PAC file {InstallProxy.Display(pac)} set for this machine says",
        (ProxySource.Install, { } proxy, { } pac) => $"through the proxy {proxy.Authority} that the PAC file {InstallProxy.Display(pac)} set for this machine names{Credential}",
        (ProxySource.Install, { } proxy, null) => $"through the proxy {proxy.Authority} set for this machine{Credential}",
        (ProxySource.WinHttp, null, _) => "directly: the machine's WinHTTP proxy settings leave RPA Control out (their bypass list, or no proxy for https)",
        (ProxySource.WinHttp, { } proxy, _) => $"through the machine's WinHTTP proxy {proxy.Authority}, with this machine's account if it asks",
        _ => "directly",
    };

    private string Credential => !CredentialsOffered ? ", with no credential (the PAC file is fetched over http)"
        : WithCredential ? ", with the user name and password set with it" : ", with this machine's account if it asks";
}

/// <summary>
/// The proxy settings every connection to RPA Control uses, the enrollment, the machine leg and the data channels alike,
/// in this order: the proxy given at enrollment (an address, or what its PAC file says for the URL), with the credentials
/// given then; else the machine's WinHTTP proxy, unless its bypass list names the host; else directly. A PAC file that
/// cannot be used, or WinHTTP settings that cannot be read, stop the connection: they never fall back to another route.
/// Credentials go only to a proxy an administrator chose: the one given by its address, the machine's WinHTTP proxy, or
/// one a PAC file fetched over https names; never to one a PAC file fetched over http names (anyone on the way could
/// change that file), and credentials given at enrollment with such a PAC file are refused. Without credentials given, a
/// proxy that asks gets this machine's account (Negotiate or NTLM). Basic, which crosses the network in clear, goes only
/// to the proxy given by its address (ControlHttp.CredentialFor).
/// </summary>
public sealed class ProxySettings
{
    private readonly IProxyMachine _machine;

    /// <param name="install">The proxy given at enrollment, or null.</param>
    /// <param name="credential">Its user name and password, or null; only with install.</param>
    public ProxySettings(InstallProxy? install, ProxyCredential? credential, IProxyMachine machine)
    {
        if (credential is not null && install is null)
            throw new ControlRouteException(ControlRouteProblem.Settings, "Proxy credentials go with a proxy set for this machine (-Proxy).");
        if (credential is not null && install is { IsClearTextPac: true })
            throw new ControlRouteException(ControlRouteProblem.Settings, $"Proxy credentials do not go with a PAC file fetched over http: {InstallProxy.ClearTextPacRule}.");
        Install = install;
        Credential = credential;
        _machine = machine;
    }

    public InstallProxy? Install { get; }
    public ProxyCredential? Credential { get; }

    /// <summary>The route to url by the source order. Throws ControlRouteException when the PAC file cannot be used, it
    /// names no proxy this machine can use, or the WinHTTP settings cannot be read.</summary>
    public ControlRoute RouteFor(Uri url)
    {
        var withCredential = Credential is not null;
        if (Install is { Address: { } address }) return new ControlRoute(ProxySource.Install, address, null, withCredential);
        if (Install is { Pac: { } pac })
        {
            var list = _machine.EvaluatePac(pac, url);
            var offered = !Install.IsClearTextPac;
            if (string.IsNullOrWhiteSpace(list)) return new ControlRoute(ProxySource.Install, null, pac, withCredential, offered);
            var picked = ProxyLists.Pick(list, url)
                ?? throw new ControlRouteException(ControlRouteProblem.Settings, $"The PAC file {InstallProxy.Display(pac)} set for this machine names no proxy this machine can use for {url.Authority}.");
            return new ControlRoute(ProxySource.Install, picked, pac, withCredential, offered);
        }
        var winHttp = _machine.ReadWinHttp();
        if (winHttp is null) return new ControlRoute(ProxySource.Direct, null, null, false);
        if (ProxyLists.Bypassed(winHttp.Bypass, url)) return new ControlRoute(ProxySource.WinHttp, null, null, false);
        return new ControlRoute(ProxySource.WinHttp, ProxyLists.Pick(winHttp.Proxy, url), null, false);
    }
}

/// <summary>Proxy lists and bypass lists as WinHTTP writes them (netsh winhttp show proxy, a PAC file's answer).</summary>
public static class ProxyLists
{
    private static readonly char[] Separators = [';', ' ', '\t', ','];

    /// <summary>The proxy of a list for url: an entry for its scheme (https= for https and wss) first, else the first entry
    /// without a scheme; each entry [scheme=][http://]host[:port], port 80 when none. Null when no entry applies (WinHTTP
    /// then connects directly). An entry naming a SOCKS or https:// proxy does not apply.</summary>
    public static Uri? Pick(string? list, Uri url)
    {
        if (string.IsNullOrWhiteSpace(list)) return null;
        var scheme = url.Scheme is "https" or "wss" ? "https" : "http";
        Uri? general = null;
        foreach (var raw in list.Split(Separators, StringSplitOptions.RemoveEmptyEntries))
        {
            var entry = raw;
            string? forScheme = null;
            var equals = entry.IndexOf('=');
            if (equals >= 0)
            {
                forScheme = entry[..equals].ToLowerInvariant();
                entry = entry[(equals + 1)..];
            }
            if (Entry(entry) is not { } proxy) continue;
            if (forScheme == scheme) return proxy;
            if (forScheme is null) general ??= proxy;
        }
        return general;
    }

    // host[:port] or http://host[:port], as an http:// proxy; null for anything else.
    private static Uri? Entry(string entry)
    {
        if (entry.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) entry = entry[7..];
        else if (entry.Contains("://", StringComparison.Ordinal)) return null;
        entry = entry.TrimEnd('/');
        if (entry.Length == 0 || entry.Contains('@') || entry.Contains('/')) return null;
        return Uri.TryCreate($"http://{entry}", UriKind.Absolute, out var uri) && uri.Host.Length > 0 && uri.AbsolutePath == "/" ? new Uri($"http://{uri.Authority}") : null;
    }

    /// <summary>Whether a bypass list names url's host: entries separated by ; or white space, each a host name with *
    /// for any characters, optionally with a scheme before it (it must be url's) and a port after it (it must be url's).
    /// &lt;local&gt; names every host without a dot.</summary>
    public static bool Bypassed(string? bypass, Uri url)
    {
        if (string.IsNullOrWhiteSpace(bypass)) return false;
        var scheme = url.Scheme is "https" or "wss" ? "https" : "http";
        var host = url.IdnHost.Trim('[', ']');
        foreach (var raw in bypass.Split(Separators, StringSplitOptions.RemoveEmptyEntries))
        {
            var entry = raw;
            if (entry.Equals("<local>", StringComparison.OrdinalIgnoreCase))
            {
                if (!host.Contains('.') && !host.Contains(':')) return true;
                continue;
            }
            var at = entry.IndexOf("://", StringComparison.Ordinal);
            if (at >= 0)
            {
                if (!entry[..at].Equals(scheme, StringComparison.OrdinalIgnoreCase)) continue;
                entry = entry[(at + 3)..];
            }
            var port = Regex.Match(entry, @":([0-9]{1,5})$");
            if (port.Success)
            {
                if (int.Parse(port.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) != url.Port) continue;
                entry = entry[..port.Index];
            }
            var pattern = "^" + Regex.Escape(entry.Trim('[', ']')).Replace("\\*", ".*", StringComparison.Ordinal) + "$";
            if (Regex.IsMatch(host, pattern, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return true;
        }
        return false;
    }
}
