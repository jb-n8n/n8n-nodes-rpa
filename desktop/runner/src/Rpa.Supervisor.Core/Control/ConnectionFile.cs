using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Rpa.Supervisor.Core.Control;

/// <summary>What an enrolled machine dials: RPA Control's public URL (the audience of every signature comes from it),
/// the machine id RPA Control gave, and the name of the machine key in the Windows key store. Ca is the CA certificate
/// pinned for this machine (PinnedCa, as PEM), Proxy its proxy (InstallProxy), both given at enrollment or later with
/// rpa set-route (RouteChange), ProxyCredential the proxy's user name and
/// password protected with DPAPI in machine scope (base64), never in clear.</summary>
public sealed record ConnectionSettings(Uri Url, string MachineId, string KeyName, string? Ca = null, string? Proxy = null, string? ProxyCredential = null);

/// <summary>
/// connection.json in %ProgramData%\RPA Runner\: the connection settings `rpa enroll` writes (SYSTEM and Administrators
/// only) and the RPA Supervisor reads. So the pinned CA and the proxy can be changed by SYSTEM and Administrators only.
/// It holds no secret in clear: the machine key stays in the key store, and the proxy's credentials are protected with
/// DPAPI (machine scope).
/// </summary>
public static class ConnectionFile
{
    public const string FileName = "connection.json";

    /// <summary>A machine key's name in the key store.</summary>
    public static readonly Regex KeyName = new(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);

    public static string Write(ConnectionSettings settings)
    {
        var o = new JsonObject
        {
            ["url"] = settings.Url.OriginalString,
            ["machineId"] = settings.MachineId,
            ["keyName"] = settings.KeyName,
        };
        if (settings.Ca is not null) o["ca"] = settings.Ca;
        if (settings.Proxy is not null) o["proxy"] = settings.Proxy;
        if (settings.ProxyCredential is not null) o["proxyCredential"] = settings.ProxyCredential;
        var text = o.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        Read(text);
        return text;
    }

    /// <summary>The settings in the file's text. Throws InvalidDataException naming the field that is missing or wrong.</summary>
    public static ConnectionSettings Read(string text)
    {
        JsonObject o;
        try
        {
            o = JsonNode.Parse(text) as JsonObject ?? throw Wrong("is not a JSON object");
        }
        catch (JsonException)
        {
            throw Wrong("is not JSON");
        }
        var url = Field(o, "url", required: true)!;
        try
        {
            ControlSignatures.AudienceOf(url);
        }
        catch (ControlProtocolException)
        {
            throw Wrong("has a url that is not RPA Control's https address");
        }
        var machineId = Field(o, "machineId", required: true)!;
        if (!ControlFormats.Matches("machineId", machineId)) throw Wrong("has a machineId that is not one");
        var keyName = Field(o, "keyName", required: true)!;
        if (!KeyName.IsMatch(keyName)) throw Wrong("has a keyName that is not one");
        var ca = Field(o, "ca", required: false);
        if (ca is not null)
        {
            try
            {
                PinnedCa.Parse(ca);
            }
            catch (InvalidDataException)
            {
                throw Wrong("has a ca that is not a root CA certificate");
            }
        }
        var proxy = Field(o, "proxy", required: false);
        if (proxy is not null)
        {
            try
            {
                InstallProxy.Parse(proxy);
            }
            catch (ControlRouteException)
            {
                throw Wrong("has a proxy that is not one");
            }
        }
        var credential = Field(o, "proxyCredential", required: false);
        if (credential is not null && (proxy is null || !IsBase64(credential))) throw Wrong("has a proxyCredential that is not one");
        return new ConnectionSettings(new Uri(url), machineId, keyName, ca, proxy, credential);
    }

    private static bool IsBase64(string text)
    {
        var bytes = new byte[text.Length];
        return Convert.TryFromBase64String(text, bytes, out var written) && written > 0;
    }

    private static string? Field(JsonObject o, string name, bool required)
    {
        if (!o.TryGetPropertyValue(name, out var node) || node is null)
            return required ? throw Wrong($"has no {name}") : null;
        if (node is JsonValue value && value.TryGetValue<string>(out var s) && s.Length > 0) return s;
        throw Wrong($"has a {name} that is not a text");
    }

    private static InvalidDataException Wrong(string what) => new($"{FileName} {what}.");
}
