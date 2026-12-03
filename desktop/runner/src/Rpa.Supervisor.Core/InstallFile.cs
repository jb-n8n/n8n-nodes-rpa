using System.Net;
using System.Text.Json;

namespace Rpa.Supervisor.Core;

/// <summary>
/// The fields of install.json the RPA Supervisor reads. The installer writes the file; it uses these names. The proxy
/// listens on runnerPort and passes connections to runnerInnerPort on 127.0.0.1, where the runner listens in the bot
/// user's session; the same for browserPort and browserInnerPort when browserPort is there. connection "outbound"
/// makes the supervisor dial out to RPA Control in every mode. screenWidth and screenHeight, both or neither, are the
/// size of the bot user's desktop that the supervisor signs in (an administrator sets them; upgrades keep them).
/// </summary>
public static class InstallFile
{
    public const string Mode = "mode";
    public const string User = "user";
    public const string RunnerPort = "runnerPort";
    public const string BrowserPort = "browserPort";
    public const string RunnerInnerPort = "runnerInnerPort";
    public const string BrowserInnerPort = "browserInnerPort";
    public const string IdleSeconds = "idleSeconds";
    public const string ListenAddresses = "listenAddresses";
    public const string Connection = "connection";
    public const string ScreenWidth = "screenWidth";
    public const string ScreenHeight = "screenHeight";

    /// <summary>The value of mode with which the supervisor runs the port proxy and signs the bot user in; with any other
    /// it does neither.</summary>
    public const string Unattended = "unattended";

    /// <summary>The value of connection with which the supervisor runs the connector, in every mode: the machine dials
    /// out to RPA Control.</summary>
    public const string Outbound = "outbound";

    /// <summary>The value of connection (also when it is missing or null) with which n8n connects to the machine.</summary>
    public const string Inbound = "inbound";

    private const int MaxIdleSeconds = 86400;
    // What a Windows user name may not hold (and @, which would make it read as a domain user), and what a domain's
    // short (NetBIOS) name may not hold besides: a dot.
    private static readonly char[] NotInUserName = ['"', '/', '\\', '[', ']', ':', ';', '|', '=', ',', '+', '*', '?', '<', '>', '@'];
    private static readonly char[] NotInDomain = [.. NotInUserName, '.'];

    /// <summary>The desktop size the supervisor signs the bot user in with when install.json sets none.</summary>
    public const int DefaultScreenWidth = 1280;
    public const int DefaultScreenHeight = 800;
    private const int MinScreenWidth = 640;
    private const int MinScreenHeight = 480;
    private const int MaxScreenSide = 4096;

    /// <summary>The supervisor's options from install.json's text, or null when mode is not unattended. Throws
    /// InvalidDataException, naming the field, when a field is missing or wrong. user may be written name, .\name or
    /// machineName\name for a local user, which the options hold as the name alone, or DOMAIN\name for a domain user (the
    /// domain's short name, at most 15 characters without a dot), which they hold as it is (Account splits it).</summary>
    public static SupervisorOptions? ToOptions(string json, string stateFile, string machineName)
    {
        var root = Parse(json);
        if (!root.TryGetProperty(Mode, out var mode) || mode.ValueKind != JsonValueKind.String || mode.GetString() != Unattended)
            return null;

        var user = root.TryGetProperty(User, out var u) && u.ValueKind == JsonValueKind.String ? u.GetString()! : "";
        if (user.Split('\\') is [var prefix, var name]
            && (prefix == "." || string.Equals(prefix, machineName, StringComparison.OrdinalIgnoreCase)))
            user = name;
        var (domain, account) = Account(user);
        if (!IsName(account, 20, NotInUserName) || (domain != LocalDomain && !IsName(domain, 15, NotInDomain)))
            throw Wrong($"{User} must name a local Windows user of this machine (name, .\\name or {machineName}\\name) or a domain user (DOMAIN\\name), the name at most 20 characters and the domain's short name at most 15 without a dot.");

        var ports = new List<PortMap> { new(Port(root, RunnerPort), Port(root, RunnerInnerPort)) };
        if (root.TryGetProperty(BrowserPort, out var browser) && browser.ValueKind != JsonValueKind.Null)
            ports.Add(new PortMap(Port(root, BrowserPort), Port(root, BrowserInnerPort)));
        var all = ports.SelectMany(p => new[] { p.ListenPort, p.TargetPort }).ToArray();
        if (all.Distinct().Count() != all.Length)
            throw Wrong("the ports the RPA Supervisor listens on and the ports it passes connections to must all be different.");

        int? idleSeconds = null;
        if (root.TryGetProperty(IdleSeconds, out var idle))
        {
            if (idle.ValueKind != JsonValueKind.Number || !idle.TryGetInt32(out var seconds) || seconds is < 0 or > MaxIdleSeconds)
                throw Wrong($"{IdleSeconds} must be a whole number from 0 to {MaxIdleSeconds}.");
            idleSeconds = seconds;
        }

        List<string> addresses = ["0.0.0.0"];
        if (root.TryGetProperty(ListenAddresses, out var listen))
        {
            if (listen.ValueKind != JsonValueKind.Array || listen.GetArrayLength() == 0
                || listen.EnumerateArray().Any(a => a.ValueKind != JsonValueKind.String || !IPAddress.TryParse(a.GetString(), out _)))
                throw Wrong($"{ListenAddresses} must be a list of IP addresses.");
            addresses = listen.EnumerateArray().Select(a => a.GetString()!).ToList();
        }

        var (width, height) = (DefaultScreenWidth, DefaultScreenHeight);
        var hasWidth = root.TryGetProperty(ScreenWidth, out var w) && w.ValueKind != JsonValueKind.Null;
        var hasHeight = root.TryGetProperty(ScreenHeight, out var h) && h.ValueKind != JsonValueKind.Null;
        if (hasWidth || hasHeight)
        {
            if (!hasWidth || !hasHeight
                || w.ValueKind != JsonValueKind.Number || !w.TryGetInt32(out width) || width is < MinScreenWidth or > MaxScreenSide
                || h.ValueKind != JsonValueKind.Number || !h.TryGetInt32(out height) || height is < MinScreenHeight or > MaxScreenSide)
                throw Wrong($"{ScreenWidth} and {ScreenHeight} go together: whole numbers from {MinScreenWidth} to {MaxScreenSide} and from {MinScreenHeight} to {MaxScreenSide} (pixels), or neither for {DefaultScreenWidth} x {DefaultScreenHeight}.");
        }

        var options = new SupervisorOptions(user, ports, addresses, StateFile: stateFile, ScreenWidth: width, ScreenHeight: height);
        return idleSeconds is { } value ? options with { IdleSeconds = value } : options;
    }

    /// <summary>The domain written for a local user of this machine: "." (the Remote Desktop client's name for it).</summary>
    public const string LocalDomain = ".";

    /// <summary>The bot user of the options (User) as its domain and its name: DOMAIN\name gives both, a plain name is a
    /// local user (LocalDomain). Windows lists a session with the name alone.</summary>
    public static (string Domain, string Name) Account(string user) =>
        user.Split('\\') is [var domain, var name] ? (domain, name) : (LocalDomain, user);

    private static bool IsName(string text, int maxLength, char[] notIn) =>
        text.Length > 0 && text.Length <= maxLength && text.Trim(' ', '.').Length > 0 && text.IndexOfAny(notIn) < 0 && !text.Any(char.IsControl);

    /// <summary>Whether install.json's connection is outbound. Missing, null or inbound: not. Throws
    /// InvalidDataException, naming the field, for any other value.</summary>
    public static bool IsOutbound(string json)
    {
        var root = Parse(json);
        if (!root.TryGetProperty(Connection, out var connection) || connection.ValueKind == JsonValueKind.Null) return false;
        if (connection.ValueKind == JsonValueKind.String && connection.GetString() is Outbound or Inbound) return connection.GetString() == Outbound;
        throw Wrong($"{Connection} must be \"{Outbound}\" or \"{Inbound}\".");
    }

    /// <summary>install.json's text with connection set to outbound and every other field as it was (rpa enroll).
    /// Throws InvalidDataException when the text is not a JSON object.</summary>
    public static string WithOutbound(string json)
    {
        Parse(json);
        if (System.Text.Json.Nodes.JsonNode.Parse(json) is not System.Text.Json.Nodes.JsonObject o) throw Wrong("the file is not a JSON object.");
        o[Connection] = Outbound;
        return o.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
    }

    private static JsonElement Parse(string json)
    {
        JsonElement root;
        try
        {
            using var document = JsonDocument.Parse(json);
            root = document.RootElement.Clone();
        }
        catch (JsonException e)
        {
            throw new InvalidDataException($"install.json is not valid JSON: {e.Message}");
        }
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidDataException("install.json is not a JSON object.");
        return root;
    }

    private static int Port(JsonElement root, string name)
    {
        if (root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var port)
            && port is >= 1 and <= 65535)
            return port;
        throw Wrong($"{name} must be a port number from 1 to 65535.");
    }

    private static InvalidDataException Wrong(string message) => new($"install.json: {message}");
}
