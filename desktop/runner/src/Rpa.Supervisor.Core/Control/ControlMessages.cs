using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Rpa.Supervisor.Core.Control;

// rpa-control/1, the protocol between RPA Control, the n8n workers and the machines (docs/reference/rpa-control-protocol.md).
// The same rules are implemented by RPA Control (images/control/protocol/messages.mjs) and the engine
// (packages/engine/src/desktop/control-protocol.ts); images/control/protocol/fixtures holds the cases all three must
// answer the same way. A parser returns only the fields this version knows (others are ignored) or throws a
// ControlProtocolException naming the code and the first field that is wrong, in the order the document lists them.

/// <summary>The names and limits of rpa-control/1 (images/control/protocol/fixtures/constants.json).</summary>
public static class ControlProtocol
{
    public const string Name = "rpa-control/1";

    public const string MachineHeader = "X-RPA-Machine";
    public const string ChannelHeader = "X-RPA-Channel";
    public const string PolicyHashHeader = "X-RPA-Policy-Hash";
    public const string RunHeader = "X-RPA-Run";

    public const string MachinePath = "/v1/machine";
    public const string ConnectPath = "/v1/connect";
    /// <summary>A data channel's path is this followed by the channel id.</summary>
    public const string DataPathPrefix = "/v1/data/";
    public const string EnrollPath = "/v1/enroll";

    /// <summary>Every secret the service issues is its kind's prefix, then 32 random bytes in base64url without padding
    /// (43 characters). A secret of one kind is never accepted as another.</summary>
    public static readonly IReadOnlyDictionary<string, string> SecretPrefixes = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        [SecretKinds.EnrollmentToken] = "rpa_et_",
        [SecretKinds.ClientKey] = "rpa_ck_",
        [SecretKinds.AdminKey] = "rpa_ak_",
        [SecretKinds.SessionCookie] = "rpa_cs_",
        [SecretKinds.ChannelSecret] = "rpa_ch_",
    };

    /// <summary>To authenticate after the upgrade, and to open the data channel after an open or resume.</summary>
    public const int AuthTimeoutMs = 10_000;
    public const int MaxUnauthenticatedPerAddress = 64;
    /// <summary>A control message, and anything a peer sends before it has authenticated.</summary>
    public const int MaxControlMessageBytes = 1024 * 1024;
    /// <summary>A message on a data channel: the engine's own limit (a 50 MiB file in base64, plus room).</summary>
    public const int MaxDataMessageBytes = 72 * 1024 * 1024;
    public const int HeartbeatIntervalMs = 20_000;
    public const int OfflineAfterMs = 60_000;
    public const int DefaultWaitMs = 300_000;
    public const int MaxWaitMs = 3_600_000;
    public const int RetryAfterSeconds = 1;
    public const int MaxRunHeaderChars = 4096;
    /// <summary>JSON nesting: the message's object counts as 1.</summary>
    public const int MaxJsonDepth = 32;
    /// <summary>UTF-16 code units, as string.Length counts them.</summary>
    public const int MaxBotNameChars = 200;
    public const int MaxErrorMessageChars = 2000;

    /// <summary>Every error code: its HTTP status and WebSocket close code, null where it is never sent that way.</summary>
    public static readonly IReadOnlyDictionary<string, (int? Http, int? Close)> Errors = new Dictionary<string, (int?, int?)>
    {
        [ControlErrors.InvalidMessage] = (400, 4400),
        [ControlErrors.UnknownType] = (null, null),
        [ControlErrors.TooLarge] = (413, 1009),
        [ControlErrors.Unauthorized] = (401, 4401),
        [ControlErrors.Forbidden] = (403, null),
        [ControlErrors.PolicyInvalid] = (403, null),
        [ControlErrors.TokenInvalid] = (403, null),
        [ControlErrors.ProofInvalid] = (400, null),
        [ControlErrors.NameTaken] = (409, null),
        [ControlErrors.NoFreeMachine] = (409, null),
        [ControlErrors.LockLost] = (409, null),
        [ControlErrors.MachineRevoked] = (410, 4410),
        [ControlErrors.MachinePending] = (null, 4403),
        [ControlErrors.MachineReleased] = (null, 4404),
        [ControlErrors.AuthTimeout] = (null, 4408),
        [ControlErrors.MachineDuplicate] = (null, 4409),
        [ControlErrors.TooManyConnections] = (429, null),
        [ControlErrors.NotLeader] = (503, 1012),
        [ControlErrors.InternalError] = (500, 1011),
    };
}

/// <summary>The kinds of secret the service issues (the keys of ControlProtocol.SecretPrefixes).</summary>
public static class SecretKinds
{
    public const string EnrollmentToken = "enrollmentToken";
    public const string ClientKey = "clientKey";
    public const string AdminKey = "adminKey";
    public const string SessionCookie = "sessionCookie";
    public const string ChannelSecret = "channelSecret";
}

/// <summary>The error codes of rpa-control/1.</summary>
public static class ControlErrors
{
    public const string InvalidMessage = "invalid_message";
    /// <summary>A parser's result only: a receiver ignores a message of a type it does not know.</summary>
    public const string UnknownType = "unknown_type";
    public const string TooLarge = "too_large";
    public const string Unauthorized = "unauthorized";
    public const string Forbidden = "forbidden";
    public const string PolicyInvalid = "policy_invalid";
    public const string TokenInvalid = "token_invalid";
    public const string ProofInvalid = "proof_invalid";
    public const string NameTaken = "name_taken";
    public const string NoFreeMachine = "no_free_machine";
    public const string LockLost = "lock_lost";
    public const string MachineRevoked = "machine_revoked";
    public const string MachinePending = "machine_pending";
    public const string MachineReleased = "machine_released";
    public const string AuthTimeout = "auth_timeout";
    public const string MachineDuplicate = "machine_duplicate";
    public const string TooManyConnections = "too_many_connections";
    public const string NotLeader = "not_leader";
    public const string InternalError = "internal_error";
}

/// <summary>What the protocol refuses. Field names where the problem is: a JSON field, a query parameter, a lowercase
/// header name, "x-rpa-run.&lt;field&gt;" inside the run metadata, or "$" for the text as a whole. The message never holds
/// a value that was given.</summary>
public sealed class ControlProtocolException : Exception
{
    public ControlProtocolException(string code, string field)
        : base($"{code}: {(field == "$" ? "the message" : field)} is not valid in {ControlProtocol.Name}")
    {
        Code = code;
        Field = field;
    }

    public string Code { get; }
    public string Field { get; }
}

/// <summary>The sign-in modes a heartbeat names.</summary>
public static class HeartbeatModes
{
    public const string Unattended = "unattended";
    public const string AutoSignIn = "autoSignIn";
    public const string SignedIn = "signedIn";
    public static readonly IReadOnlyList<string> All = [Unattended, AutoSignIn, SignedIn];
}

/// <summary>The state of the bot user's Windows session a heartbeat names.</summary>
public static class HeartbeatSessions
{
    public const string Active = "active";
    public const string Disconnected = "disconnected";
    public const string SignedOut = "signedOut";
    public const string Other = "other";
    public static readonly IReadOnlyList<string> All = [Active, Disconnected, SignedOut, Other];
}

/// <summary>What a run through RPA Control is for, as the run metadata names it.</summary>
public static class RunModes
{
    public static readonly IReadOnlyList<string> All = ["run", "repair", "proof", "import", "try"];
}

/// <summary>A message, request or answer of the protocol, as the JSON the fixtures compare.</summary>
public abstract record ControlValue
{
    public abstract JsonObject ToJsonNode();
    public string ToJson() => ToJsonNode().ToJsonString();
}

/// <summary>What a machine receives on the machine leg.</summary>
public abstract record ServiceMessage : ControlValue
{
    public abstract string Type { get; }
}

public sealed record Challenge(string Nonce) : ServiceMessage
{
    public override string Type => "challenge";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["protocol"] = ControlProtocol.Name, ["nonce"] = Nonce };
}

public sealed record Welcome(string Machine, string Name, string Pool) : ServiceMessage
{
    public override string Type => "welcome";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["machine"] = Machine, ["name"] = Name, ["pool"] = Pool };
}

public sealed record OpenChannel(string Channel, string Nonce) : ServiceMessage
{
    public override string Type => "open";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["channel"] = Channel, ["nonce"] = Nonce };
}

public sealed record ResumeChannel(string Channel, string Nonce) : ServiceMessage
{
    public override string Type => "resume";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["channel"] = Channel, ["nonce"] = Nonce };
}

public sealed record Revoked : ServiceMessage
{
    public override string Type => "revoked";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type };
}

/// <summary>What the service receives on the machine leg.</summary>
public abstract record MachineMessage : ControlValue
{
    public abstract string Type { get; }
}

public sealed record MachineAuth(string Machine, string Signature) : MachineMessage
{
    public override string Type => "auth";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["machine"] = Machine, ["signature"] = Signature };
}

/// <summary>A heartbeat. Mode is one of HeartbeatModes, Session one of HeartbeatSessions; Channel is the data channel
/// the machine holds, if any.</summary>
public sealed record Heartbeat(string Version, string Mode, string Session, bool Busy, string? Channel, string PolicyHash) : MachineMessage
{
    public override string Type => "heartbeat";
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject
        {
            ["type"] = Type, ["version"] = Version, ["protocol"] = ControlProtocol.Name, ["mode"] = Mode, ["session"] = Session, ["busy"] = Busy,
        };
        if (Channel is not null) o["channel"] = Channel;
        o["policyHash"] = PolicyHash;
        return o;
    }
}

public sealed record RunMetadata(string WorkflowId, string ExecutionId, string Mode, string? Bot, int? Version, string Hash, string? KeyFingerprint) : ControlValue
{
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["workflowId"] = WorkflowId, ["executionId"] = ExecutionId, ["mode"] = Mode };
        if (Bot is not null) o["bot"] = Bot;
        if (Version is not null) o["version"] = Version;
        o["hash"] = Hash;
        if (KeyFingerprint is not null) o["keyFingerprint"] = KeyFingerprint;
        return o;
    }
}

/// <summary>A worker's /v1/connect. TargetKind is machine, pool or resume.</summary>
public sealed record ConnectRequest(string TargetKind, string Target, int WaitMs, string ClientKey, string? PolicyHash, RunMetadata Run) : ControlValue
{
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject
        {
            ["target"] = new JsonObject { [TargetKind] = Target }, ["waitMs"] = WaitMs, ["clientKey"] = ClientKey,
        };
        if (PolicyHash is not null) o["policyHash"] = PolicyHash;
        o["run"] = Run.ToJsonNode();
        return o;
    }
}

public sealed record ConnectAnswer(string Machine, string Channel) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["machine"] = Machine, ["channel"] = Channel };
}

public sealed record DataRequest(string Channel, string Machine, string Signature) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["channel"] = Channel, ["machine"] = Machine, ["signature"] = Signature };
}

public sealed record EnrollRequest(string Token, string Name, string PublicKey, string Proof, string? CurrentKeyProof) : ControlValue
{
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["token"] = Token, ["name"] = Name, ["publicKey"] = PublicKey, ["proof"] = Proof };
        if (CurrentKeyProof is not null) o["currentKeyProof"] = CurrentKeyProof;
        return o;
    }
}

/// <summary>Status is active, or pending until an admin approves the machine.</summary>
public sealed record EnrollAnswer(string Machine, string Name, string Pool, string Status) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["machine"] = Machine, ["name"] = Name, ["pool"] = Pool, ["status"] = Status };
}

public sealed record ErrorAnswer(string Error, string Message) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["error"] = Error, ["message"] = Message };
}

/// <summary>The parsers, and the builders for what a machine sends.</summary>
public static class ControlMessages
{
    private static readonly Regex Hex64 = new(@"\A[0-9a-f]{64}\z");
    private static readonly Regex Channel = new(@"\A[0-9a-f]{32}\z");
    private static readonly Regex MachineId = new(@"\A[A-Za-z0-9_-]{1,64}\z");
    private static readonly Regex Name = new(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,62}\z");
    private static readonly Regex N8nId = new(@"\A[A-Za-z0-9_-]{1,64}\z");
    private static readonly Regex Version = new(@"\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?\z");
    private static readonly Regex ErrorCode = new(@"\A[a-z][a-z0-9_]{0,63}\z");
    private static readonly Regex WaitMs = new(@"\A(?:0|[1-9][0-9]{0,6})\z");
    private static readonly Regex Bearer = new(@"\ABearer (rpa_ck_[A-Za-z0-9_-]{43})\z");
    private static readonly Regex SignatureAuth = new(@"\ARPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})\z");
    private static readonly Regex DataPath = new(@"\A/v1/data/([0-9a-f]{32})\z");
    private static readonly Regex Base64UrlChars = new(@"\A[A-Za-z0-9_-]*\z");
    private static readonly string[] EnrollStatuses = ["active", "pending"];
    private static readonly string[] Targets = ["machine", "pool", "resume"];
    private static readonly string[] QueryNames = ["machine", "pool", "resume", "waitMs"];
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    internal static ControlProtocolException Invalid(string field) => new(ControlErrors.InvalidMessage, field);

    // ---- JSON

    /// <summary>The JSON object of a control message, or throws too_large or invalid_message at "$".</summary>
    private static JsonElement DecodeObject(string? text)
    {
        if (text is null) throw Invalid("$");
        if (Encoding.UTF8.GetByteCount(text) > ControlProtocol.MaxControlMessageBytes) throw new ControlProtocolException(ControlErrors.TooLarge, "$");
        if (!WellFormed(text)) throw Invalid("$");
        JsonElement root;
        try
        {
            using var document = JsonDocument.Parse(text);
            root = document.RootElement.Clone();
        }
        catch (Exception e) when (e is JsonException or ArgumentException)
        {
            throw Invalid("$");
        }
        if (root.ValueKind != JsonValueKind.Object || !Sound(root, 1)) throw Invalid("$");
        return root;
    }

    /// <summary>No unpaired surrogate.</summary>
    internal static bool WellFormed(string s)
    {
        for (var i = 0; i < s.Length; i++)
        {
            if (char.IsHighSurrogate(s[i]))
            {
                if (i + 1 >= s.Length || !char.IsLowSurrogate(s[i + 1])) return false;
                i++;
            }
            else if (char.IsLowSurrogate(s[i])) return false;
        }
        return true;
    }

    /// <summary>No deeper than MaxJsonDepth, and every string (names too) well-formed UTF-16.</summary>
    private static bool Sound(JsonElement value, int depth)
    {
        if (depth > ControlProtocol.MaxJsonDepth) return false;
        if (value.ValueKind == JsonValueKind.Object)
        {
            foreach (var p in value.EnumerateObject())
                if (!StringOk(() => p.Name) || !ItemOk(p.Value, depth)) return false;
            return true;
        }
        foreach (var item in value.EnumerateArray())
            if (!ItemOk(item, depth)) return false;
        return true;
    }

    private static bool ItemOk(JsonElement item, int depth) => item.ValueKind switch
    {
        JsonValueKind.String => StringOk(() => item.GetString()!),
        JsonValueKind.Object or JsonValueKind.Array => Sound(item, depth + 1),
        _ => true,
    };

    private static bool StringOk(Func<string> read)
    {
        try
        {
            return WellFormed(read());
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    /// <summary>A field of an object; a name given twice counts with its last value, as JSON.parse does.</summary>
    private static bool TryField(JsonElement obj, string name, out JsonElement value)
    {
        var found = false;
        value = default;
        foreach (var p in obj.EnumerateObject())
        {
            if (!p.NameEquals(name)) continue;
            value = p.Value;
            found = true;
        }
        return found;
    }

    private static string Str(JsonElement obj, string name, Func<string, bool> ok)
    {
        if (!TryField(obj, name, out var v) || v.ValueKind != JsonValueKind.String) throw Invalid(name);
        var s = v.GetString()!;
        return ok(s) ? s : throw Invalid(name);
    }

    private static string Str(JsonElement obj, string name, Regex re) => Str(obj, name, re.IsMatch);

    private static string? OptionalStr(JsonElement obj, string name, Func<string, bool> ok) => TryField(obj, name, out _) ? Str(obj, name, ok) : null;

    private static string OneOf(JsonElement obj, string name, IReadOnlyList<string> values) => Str(obj, name, s => values.Contains(s, StringComparer.Ordinal));

    private static bool Bool(JsonElement obj, string name)
    {
        if (!TryField(obj, name, out var v) || v.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid(name);
        return v.GetBoolean();
    }

    private static string TypeOf(JsonElement obj, string[] known)
    {
        var type = Str(obj, "type", _ => true);
        return known.Contains(type, StringComparer.Ordinal) ? type : throw new ControlProtocolException(ControlErrors.UnknownType, "type");
    }

    private static bool IsBotName(string s) => s.Length is >= 1 and <= ControlProtocol.MaxBotNameChars && !s.Any(char.IsControl);

    private static int? RunVersion(JsonElement obj)
    {
        if (!TryField(obj, "version", out var v)) return null;
        // A JSON number whose value is a whole number in range, however it is written (3, 3.0, 3e0), as JSON.parse reads it.
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetDouble(out var d) || !double.IsFinite(d) || d != Math.Floor(d) || d is < 1 or > int.MaxValue)
            throw Invalid("version");
        return (int)d;
    }

    // ---- machine leg

    /// <summary>What a machine receives on the machine leg: challenge, welcome, open, resume or revoked.</summary>
    public static ServiceMessage ParseServiceMessage(string? text)
    {
        var m = DecodeObject(text);
        return TypeOf(m, ["challenge", "welcome", "open", "resume", "revoked"]) switch
        {
            "challenge" => ReadChallenge(m),
            "welcome" => new Welcome(Str(m, "machine", MachineId), Str(m, "name", Name), Str(m, "pool", Name)),
            "open" => new OpenChannel(Str(m, "channel", Channel), Str(m, "nonce", Hex64)),
            "resume" => new ResumeChannel(Str(m, "channel", Channel), Str(m, "nonce", Hex64)),
            _ => new Revoked(),
        };
    }

    private static Challenge ReadChallenge(JsonElement m)
    {
        Str(m, "protocol", s => s == ControlProtocol.Name);
        return new Challenge(Str(m, "nonce", Hex64));
    }

    /// <summary>What the service receives on the machine leg: auth, then heartbeats.</summary>
    public static MachineMessage ParseMachineMessage(string? text)
    {
        var m = DecodeObject(text);
        if (TypeOf(m, ["auth", "heartbeat"]) == "auth") return new MachineAuth(Str(m, "machine", MachineId), Str(m, "signature", ControlSignatures.IsSignature));
        var version = Str(m, "version", Version);
        Str(m, "protocol", s => s == ControlProtocol.Name);
        var mode = OneOf(m, "mode", HeartbeatModes.All);
        var session = OneOf(m, "session", HeartbeatSessions.All);
        var busy = Bool(m, "busy");
        var channel = OptionalStr(m, "channel", Channel.IsMatch);
        return new Heartbeat(version, mode, session, busy, channel, Str(m, "policyHash", Hex64));
    }

    // ---- worker leg

    /// <summary>The run metadata a worker sends (the JSON inside X-RPA-Run).</summary>
    public static RunMetadata ParseRunMetadata(string? text)
    {
        var r = DecodeObject(text);
        var workflowId = Str(r, "workflowId", N8nId);
        var executionId = Str(r, "executionId", N8nId);
        var mode = OneOf(r, "mode", RunModes.All);
        var bot = OptionalStr(r, "bot", IsBotName);
        var version = RunVersion(r);
        var hash = Str(r, "hash", Hex64);
        return new RunMetadata(workflowId, executionId, mode, bot, version, hash, OptionalStr(r, "keyFingerprint", Hex64.IsMatch));
    }

    /// <summary>A header by its lowercase name; header names are compared in ASCII without case.</summary>
    private static string? Header(IReadOnlyDictionary<string, string> headers, string lower)
    {
        foreach (var (k, v) in headers)
            if (AsciiLower(k) == lower) return v;
        return null;
    }

    private static string AsciiLower(string s) => string.Create(s.Length, s, (span, src) =>
    {
        for (var i = 0; i < src.Length; i++) span[i] = src[i] is >= 'A' and <= 'Z' ? (char)(src[i] + 32) : src[i];
    });

    private static RunMetadata RunHeader(string? value)
    {
        if (value is null) throw Invalid("x-rpa-run");
        if (value.Length > ControlProtocol.MaxRunHeaderChars) throw new ControlProtocolException(ControlErrors.TooLarge, "x-rpa-run");
        var raw = ControlSignatures.Base64UrlDecode(value) ?? throw Invalid("x-rpa-run");
        string text;
        try
        {
            text = StrictUtf8.GetString(raw);
        }
        catch (DecoderFallbackException)
        {
            throw Invalid("x-rpa-run");
        }
        try
        {
            return ParseRunMetadata(text);
        }
        catch (ControlProtocolException e)
        {
            throw Invalid(e.Field == "$" ? "x-rpa-run" : $"x-rpa-run.{e.Field}");
        }
    }

    /// <summary>A worker's upgrade request to /v1/connect: the query without "?" (values taken as written, never
    /// percent-decoded) and the headers. Checked in this order: Authorization (unauthorized), the query, the target,
    /// waitMs, X-RPA-Policy-Hash, X-RPA-Run.</summary>
    public static ConnectRequest ParseConnectRequest(string? query, IReadOnlyDictionary<string, string> headers)
    {
        var bearer = Bearer.Match(Header(headers, "authorization") ?? "");
        if (!bearer.Success || !ControlSignatures.IsSecret(SecretKinds.ClientKey, bearer.Groups[1].Value)) throw new ControlProtocolException(ControlErrors.Unauthorized, "authorization");
        var q = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var part in (query ?? "").Split('&'))
        {
            if (part.Length == 0) continue;
            var at = part.IndexOf('=', StringComparison.Ordinal);
            if (at < 0) throw Invalid("query");
            var name = part[..at];
            if (!QueryNames.Contains(name, StringComparer.Ordinal)) continue;
            if (!q.TryAdd(name, part[(at + 1)..])) throw Invalid(name);
        }
        var given = Targets.Where(q.ContainsKey).ToArray();
        if (given.Length != 1) throw Invalid("target");
        var kind = given[0];
        if (!(kind == "resume" ? Channel : Name).IsMatch(q[kind])) throw Invalid(kind);
        var waitMs = ControlProtocol.DefaultWaitMs;
        if (q.TryGetValue("waitMs", out var wait))
        {
            if (!WaitMs.IsMatch(wait) || int.Parse(wait, System.Globalization.CultureInfo.InvariantCulture) > ControlProtocol.MaxWaitMs) throw Invalid("waitMs");
            waitMs = int.Parse(wait, System.Globalization.CultureInfo.InvariantCulture);
        }
        var policyHash = Header(headers, "x-rpa-policy-hash");
        if (policyHash is not null && !Hex64.IsMatch(policyHash)) throw Invalid("x-rpa-policy-hash");
        var run = RunHeader(Header(headers, "x-rpa-run"));
        return new ConnectRequest(kind, q[kind], waitMs, bearer.Groups[1].Value, policyHash, run);
    }

    /// <summary>The headers of the 101 a worker gets.</summary>
    public static ConnectAnswer ParseConnectAnswer(IReadOnlyDictionary<string, string> headers)
    {
        var machine = Header(headers, "x-rpa-machine");
        if (machine is null || !Name.IsMatch(machine)) throw Invalid("x-rpa-machine");
        var channel = Header(headers, "x-rpa-channel");
        if (channel is null || !Channel.IsMatch(channel)) throw Invalid("x-rpa-channel");
        return new ConnectAnswer(machine, channel);
    }

    /// <summary>A machine's upgrade request for a data channel: the request path (with any query) and the headers.</summary>
    public static DataRequest ParseDataRequest(string? path, IReadOnlyDictionary<string, string> headers)
    {
        var auth = SignatureAuth.Match(Header(headers, "authorization") ?? "");
        if (!auth.Success || !ControlSignatures.IsSignature(auth.Groups[2].Value)) throw new ControlProtocolException(ControlErrors.Unauthorized, "authorization");
        var m = DataPath.Match(path ?? "");
        if (!m.Success) throw Invalid("channel");
        return new DataRequest(m.Groups[1].Value, auth.Groups[1].Value, auth.Groups[2].Value);
    }

    // ---- enrollment and errors

    public static EnrollRequest ParseEnrollRequest(string? text)
    {
        var r = DecodeObject(text);
        var token = Str(r, "token", t => ControlSignatures.IsSecret(SecretKinds.EnrollmentToken, t));
        var name = Str(r, "name", Name);
        var publicKey = Str(r, "publicKey", ControlSignatures.IsPublicKey);
        var proof = Str(r, "proof", ControlSignatures.IsSignature);
        return new EnrollRequest(token, name, publicKey, proof, OptionalStr(r, "currentKeyProof", ControlSignatures.IsSignature));
    }

    public static EnrollAnswer ParseEnrollAnswer(string? text)
    {
        var a = DecodeObject(text);
        return new EnrollAnswer(Str(a, "machine", MachineId), Str(a, "name", Name), Str(a, "pool", Name), OneOf(a, "status", EnrollStatuses));
    }

    /// <summary>The JSON body of every refusal over HTTP. A code this version does not know is kept as it is.</summary>
    public static ErrorAnswer ParseErrorAnswer(string? text)
    {
        var a = DecodeObject(text);
        return new ErrorAnswer(Str(a, "error", ErrorCode), Str(a, "message", s => s.Length <= ControlProtocol.MaxErrorMessageChars));
    }

    // ---- what a machine sends: each built, then read back by its parser, so nothing invalid leaves

    public static string AuthMessage(string machine, string signature) => Checked(new MachineAuth(machine, signature));

    public static string HeartbeatMessage(string version, string mode, string session, bool busy, string? channel, string policyHash) =>
        Checked(new Heartbeat(version, mode, session, busy, channel, policyHash));

    public static string EnrollBody(string token, string name, string publicKey, string proof, string? currentKeyProof = null)
    {
        var text = new EnrollRequest(token, name, publicKey, proof, currentKeyProof).ToJson();
        ParseEnrollRequest(text);
        return text;
    }

    private static string Checked(MachineMessage message)
    {
        var text = message.ToJson();
        ParseMachineMessage(text);
        return text;
    }

    /// <summary>The Authorization value of a data channel request.</summary>
    public static string DataAuthorization(string machine, string signature)
    {
        if (!MachineId.IsMatch(machine)) throw Invalid("machine");
        if (!ControlSignatures.IsSignature(signature)) throw Invalid("signature");
        return $"RPA-Signature {machine} {signature}";
    }

    /// <summary>The path of a data channel.</summary>
    public static string DataPathOf(string channel) => Channel.IsMatch(channel) ? ControlProtocol.DataPathPrefix + channel : throw Invalid("channel");

    internal static bool IsMachineId(string s) => MachineId.IsMatch(s);
    internal static bool IsName(string s) => Name.IsMatch(s);
    internal static bool IsHex64(string s) => Hex64.IsMatch(s);
    internal static bool IsChannel(string s) => Channel.IsMatch(s);
    internal static bool IsBase64UrlChars(string s) => Base64UrlChars.IsMatch(s);
}

/// <summary>What a machine signs, and the checks of keys and signatures. ECDSA P-256 with SHA-256 over the UTF-8 text;
/// a signature is r and s (32 bytes each, IEEE P1363, as CNG makes it) in base64url; a public key is its
/// SubjectPublicKeyInfo DER (uncompressed point) in base64url.</summary>
public static class ControlSignatures
{
    public const string Machine = "machine";
    public const string Data = "data";
    public const string Enroll = "enroll";
    public const string EnrollCurrentKey = "enroll-current-key";

    private const int SecretBytes = 32;
    private const int SignatureBytes = 64;
    private const int PublicKeyBytes = 91;
    private static readonly byte[] P256SpkiPrefix = Convert.FromHexString("3059301306072a8648ce3d020106082a8648ce3d03010703420004");
    private static readonly BigInteger P = BigInteger.Parse("0ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture);
    private static readonly BigInteger B = BigInteger.Parse("05ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>The fields of each purpose, in order, and how each is checked.</summary>
    private static readonly Dictionary<string, (string Name, Func<string, bool> Ok)[]> Purposes = new(StringComparer.Ordinal)
    {
        [Machine] = [("machine", ControlMessages.IsMachineId), ("nonce", ControlMessages.IsHex64)],
        [Data] = [("machine", ControlMessages.IsMachineId), ("channel", ControlMessages.IsChannel), ("nonce", ControlMessages.IsHex64)],
        [Enroll] = [("name", ControlMessages.IsName), ("publicKey", IsPublicKey), ("tokenHash", ControlMessages.IsHex64)],
        [EnrollCurrentKey] = [("name", ControlMessages.IsName), ("publicKey", IsPublicKey), ("tokenHash", ControlMessages.IsHex64)],
    };

    /// <summary>The exact text a machine signs: the protocol, the purpose, then the purpose's fields, joined by "\n" with no
    /// line break at the end. No field can hold a line break.</summary>
    public static string SignedText(string purpose, IReadOnlyDictionary<string, string> fields)
    {
        if (!Purposes.TryGetValue(purpose, out var spec)) throw ControlMessages.Invalid("purpose");
        var values = spec.Select(f => fields.TryGetValue(f.Name, out var v) && f.Ok(v) ? v : throw ControlMessages.Invalid(f.Name));
        return string.Join('\n', new[] { ControlProtocol.Name, purpose }.Concat(values));
    }

    public static string MachineText(string machine, string nonce) =>
        SignedText(Machine, new Dictionary<string, string> { ["machine"] = machine, ["nonce"] = nonce });

    public static string DataText(string machine, string channel, string nonce) =>
        SignedText(Data, new Dictionary<string, string> { ["machine"] = machine, ["channel"] = channel, ["nonce"] = nonce });

    public static string EnrollText(string name, string publicKey, string tokenHash, bool currentKey = false) =>
        SignedText(currentKey ? EnrollCurrentKey : Enroll, new Dictionary<string, string> { ["name"] = name, ["publicKey"] = publicKey, ["tokenHash"] = tokenHash });

    /// <summary>Whether the signature is the key's signature of the text. Malformed input is false, never an exception.</summary>
    public static bool Verify(string publicKey, string text, string signature)
    {
        if (!IsPublicKey(publicKey) || Base64Url(signature, SignatureBytes) is not { } sig) return false;
        using var key = ECDsa.Create();
        try
        {
            key.ImportSubjectPublicKeyInfo(Base64Url(publicKey, PublicKeyBytes)!, out _);
            return key.VerifyData(Encoding.UTF8.GetBytes(text), sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        }
        catch (CryptographicException)
        {
            return false;
        }
    }

    /// <summary>Signs with a P-256 key (a software key in tests; the machine's key is in CNG and signs the same way).</summary>
    public static string Sign(ECDsa key, string text) =>
        Base64UrlEncode(key.SignData(Encoding.UTF8.GetBytes(text), HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));

    /// <summary>A P-256 key's public half as the protocol writes it.</summary>
    public static string PublicKeyText(ECDsa key)
    {
        var text = Base64UrlEncode(key.ExportSubjectPublicKeyInfo());
        return IsPublicKey(text) ? text : throw ControlMessages.Invalid("publicKey");
    }

    /// <summary>A secret of a kind (SecretKinds) as given, or throws invalid_message at "secret" (or "kind").</summary>
    public static string ParseSecret(string kind, string secret)
    {
        if (!ControlProtocol.SecretPrefixes.ContainsKey(kind)) throw ControlMessages.Invalid("kind");
        return IsSecret(kind, secret) ? secret : throw ControlMessages.Invalid("secret");
    }

    /// <summary>How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex.</summary>
    public static string SecretHash(string secret) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();

    public static string NewNonce() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    internal static bool IsSecret(string kind, string s) =>
        ControlProtocol.SecretPrefixes.TryGetValue(kind, out var prefix) && s.StartsWith(prefix, StringComparison.Ordinal)
        && Base64Url(s[prefix.Length..], SecretBytes) is not null;
    internal static bool IsSignature(string s) => Base64Url(s, SignatureBytes) is not null;

    /// <summary>An uncompressed P-256 point in SubjectPublicKeyInfo DER, with both coordinates below p and on the curve.</summary>
    internal static bool IsPublicKey(string s)
    {
        if (Base64Url(s, PublicKeyBytes) is not { } raw || !raw.AsSpan(0, P256SpkiPrefix.Length).SequenceEqual(P256SpkiPrefix)) return false;
        var x = new BigInteger(raw.AsSpan(27, 32), isUnsigned: true, isBigEndian: true);
        var y = new BigInteger(raw.AsSpan(59, 32), isUnsigned: true, isBigEndian: true);
        if (x >= P || y >= P) return false;
        var right = ((x * x * x - 3 * x + B) % P + P) % P;
        return y * y % P == right;
    }

    /// <summary>Base64url without padding of exactly `bytes` bytes, in its one canonical spelling; else null.</summary>
    private static byte[]? Base64Url(string? text, int bytes)
    {
        if (text is null || text.Length != (bytes * 4 + 2) / 3) return null;
        var raw = Base64UrlDecode(text);
        return raw is not null && raw.Length == bytes ? raw : null;
    }

    /// <summary>Base64url without padding, in its one canonical spelling, of any length; else null.</summary>
    internal static byte[]? Base64UrlDecode(string text)
    {
        if (!ControlMessages.IsBase64UrlChars(text) || text.Length % 4 == 1) return null;
        var padded = text.Replace('-', '+').Replace('_', '/') + new string('=', (4 - text.Length % 4) % 4);
        byte[] raw;
        try
        {
            raw = Convert.FromBase64String(padded);
        }
        catch (FormatException)
        {
            return null;
        }
        return Base64UrlEncode(raw) == text ? raw : null;
    }

    internal static string Base64UrlEncode(byte[] raw) => Convert.ToBase64String(raw).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
