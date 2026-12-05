using System.Diagnostics;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Rpa.Supervisor.Core.Control;

// rpa-control/1, the protocol between RPA Control, the n8n workers and the machines (docs/reference/rpa-control-protocol.md).
//
// Three copies of this contract exist on purpose: this one (the RPA Supervisor, C#), RPA Control's
// (images/control/protocol/limits.mjs and messages.mjs, Node) and the engine's
// (packages/engine/src/desktop/control-protocol.ts: the engine is private and is bundled into the node package, which
// loads RPA Control's .mjs copy at run time, and the engine keeps its own typed copy of the worker leg). Each checks
// itself against images/control/protocol/fixtures: constants.json for the names and limits, the other files for the
// cases all three must answer the same way. A change goes to the document, the fixtures and all three copies together.
//
// The machine side implements every part of constants.json except the work queues and the audit log (constants.json
// lists them under machineSide.without). A parser returns only the fields this version knows (others are ignored) or
// throws a ControlProtocolException naming the code and the first field that is wrong, in the order the document
// lists them.

/// <summary>The names and limits of rpa-control/1 (images/control/protocol/fixtures/constants.json).</summary>
public static class ControlProtocol
{
    public const string Name = "rpa-control/1";

    /// <summary>On the worker's request: the SHA-256 of the policy the worker read. Declared, not verified.</summary>
    public const string PolicyHashHeader = "X-RPA-Policy-Hash";
    /// <summary>On the worker's request: the run metadata, JSON in base64url. Declared, not verified.</summary>
    public const string RunHeader = "X-RPA-Run";

    /// <summary>The path prefix /v1 is the protocol version.</summary>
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

    // Bytes of each binary value before it is written as hex or base64url.
    public const int NonceBytes = 32;
    public const int ChannelBytes = 16;
    public const int SignatureBytes = 64;
    public const int PublicKeyBytes = 91;
    public const int SecretBytes = 32;

    /// <summary>A machine has this long to authenticate, from the moment the challenge is sent.</summary>
    public const int AuthTimeoutMs = 10_000;
    /// <summary>A machine closes a connection on which no welcome arrived this long after the upgrade (pings do not
    /// extend it), with MachineCloses.WelcomeTimeout, and backs off.</summary>
    public const int WelcomeTimeoutMs = 30_000;
    /// <summary>A machine has this long to open the data channel after an open.</summary>
    public const int OpenTimeoutMs = 10_000;
    /// <summary>A one-shot request (a data channel open, an enrollment) answered 503 not_leader (the connection reached
    /// the replica that does not lead) is sent again on a new connection this long (plus up to RetryJitterPercent of it)
    /// after, within the request's time (ControlReconnect.NotLeaderAgainMs).</summary>
    public const int NotLeaderRetryMs = 250;
    /// <summary>A machine leg refused with 503 not_leader or closed 1012 not_leader waits by the leader backoff
    /// (ControlReconnect.LeaderBackoffMs), without raising the back off's attempt count, while less than this has
    /// passed since the first not_leader of an unbroken row of them; then the back off goes on.</summary>
    public const int LeaderSearchMs = 60_000;
    /// <summary>A machine tries at most this many data channels in any minute; it ignores an open beyond that.</summary>
    public const int MaxChannelAttemptsPerMinute = 10;
    /// <summary>A machine remembers at least this many channel ids it acted on (across machine legs and minutes) and
    /// ignores an open for any of them.</summary>
    public const int RememberedChannelIds = 1024;
    public const int MaxUnauthenticatedPerAddress = 64;
    public const int MaxUnauthenticatedTotal = 4096;
    public const int Ipv6PrefixBits = 64;
    /// <summary>Any message before authentication.</summary>
    public const int MaxPreAuthMessageBytes = 4096;
    /// <summary>A control message after authentication.</summary>
    public const int MaxControlMessageBytes = 1024 * 1024;
    /// <summary>A message on a data channel: the engine's own limit (a 50 MiB file in base64, plus room).</summary>
    public const int MaxDataMessageBytes = 72 * 1024 * 1024;
    public const int HeartbeatIntervalMs = 20_000;
    /// <summary>A heartbeat on a change goes at once, but never sooner than this after the last one.</summary>
    public const int MinHeartbeatGapMs = 1000;
    public const int OfflineAfterMs = 60_000;
    /// <summary>RPA Control pings every machine leg this often.</summary>
    public const int PingIntervalMs = 20_000;
    /// <summary>A machine that received nothing (ping or message) for this long closes the leg and connects again.</summary>
    public const int SilenceTimeoutMs = 60_000;
    /// <summary>A machine gives up a connection attempt whose upgrade got no answer within this long, and backs off.</summary>
    public const int ConnectTimeoutMs = 60_000;
    /// <summary>After a close frame was sent or received, an end waits at most this long for the peer to end the TCP
    /// connection, then ends it itself.</summary>
    public const int CloseHandshakeTimeoutMs = 1000;
    public const int DuplicateProbeMs = 5000;
    /// <summary>After authentication, at most MaxMachineMessages control messages in any MachineMessageWindowMs.</summary>
    public const int MaxMachineMessages = 30;
    public const int MachineMessageWindowMs = 20_000;
    public const int DefaultWaitMs = 300_000;
    public const int MaxWaitMs = 3_600_000;
    public const int RetryAfterSeconds = 1;
    /// <summary>A client reads a larger Retry-After as this; one that is not a whole number of seconds, or given in two
    /// or more headers, is ignored (ControlReconnect.RetryAfterSeconds).</summary>
    public const int MaxRetryAfterSeconds = 3600;
    public const int BackoffInitialMs = 1000;
    public const int BackoffMaxMs = 60_000;
    /// <summary>A machine waiting for approval, or refused by something that is not RPA Control, connects again after
    /// this long plus a random part of it (RetryJitterPercent).</summary>
    public const int PendingRetryMs = 60_000;
    /// <summary>A machine told it is revoked or released connects again after this long plus a random part of it
    /// (RetryJitterPercent), for as long as the answer repeats: no answer stops a machine for good in version 1.</summary>
    public const int ParkedRetryMs = 3_600_000;
    /// <summary>The pending and parked waits, and a Retry-After that decides a wait, are lengthened by a random 0 to this
    /// percent of themselves (one random number in [0, 1) per wait, so never by the whole percent), so a fleet refused
    /// together does not come back together.</summary>
    public const int RetryJitterPercent = 50;
    /// <summary>The backoff starts again only after the machine leg stayed authenticated (after welcome) this long.</summary>
    public const int StableAfterMs = 60_000;
    /// <summary>A machine's first connection attempt after its process starts waits a random time up to this long.</summary>
    public const int MaxStartDelayMs = 5000;
    public const int MaxRunHeaderChars = 4096;
    /// <summary>JSON nesting: the message's object counts as 1.</summary>
    public const int MaxJsonDepth = 32;
    /// <summary>UTF-16 code units, as string.Length counts them.</summary>
    public const int MaxBotNameChars = 200;
    public const int MaxErrorMessageChars = 2000;
    /// <summary>A client reads at most this much of a refusal's body; a longer body is not an error body of this
    /// protocol, and the status alone decides.</summary>
    public const int MaxRefusalBodyBytes = 65_536;
    public const int MaxRunVersion = int.MaxValue;
    public const int MaxFeatures = 32;
    /// <summary>Frames of one fragmented WebSocket message (more: close 1009); no fragment but the last may be empty (close 1002).</summary>
    public const int MaxFragments = 8192;
    /// <summary>A sender's fragments are at least this long, except the last.</summary>
    public const int MinFragmentBytes = 16_384;
    public const int EnrollmentTokenMaxUses = 500;
    public const int EnrollmentTokenMaxHours = 168;

    /// <summary>Characters a bot name must not hold, as inclusive ranges of UTF-16 code units: control characters, and
    /// invisible and direction characters. An explicit list, not a Unicode category, so every runtime refuses the same.</summary>
    public static readonly IReadOnlyList<(int From, int To)> BotNameRefused =
    [
        (0x0000, 0x001f), (0x007f, 0x009f), (0x00ad, 0x00ad), (0x061c, 0x061c), (0x180e, 0x180e),
        (0x200b, 0x200f), (0x2028, 0x202e), (0x2060, 0x206f), (0xfeff, 0xfeff),
    ];

    /// <summary>The values each open enumeration knows today. A parser accepts any value of the enumValue format and
    /// returns it as given; an enrollment status that is not active counts as not active.</summary>
    public static readonly IReadOnlyDictionary<string, IReadOnlyList<string>> Enums = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
    {
        ["heartbeatMode"] = HeartbeatModes.All,
        ["heartbeatSession"] = HeartbeatSessions.All,
        ["runMode"] = RunModes.All,
        ["enrollStatus"] = EnrollStatuses.All,
    };

    /// <summary>Every error code: its HTTP status, its WebSocket close code (null where it is never sent that way), who
    /// sends it (service, worker, any; null for unknown_type, a parser's result only), and what a machine and a worker do
    /// when they get it (ControlReconnect): retry, pending, parked (a machine only) or stop (a worker only); null where
    /// that side never gets it.</summary>
    public static readonly IReadOnlyDictionary<string, (int? Http, int? Close, string? Sender, string? Machine, string? Worker)> Errors =
        new Dictionary<string, (int?, int?, string?, string?, string?)>(StringComparer.Ordinal)
    {
        [ControlErrors.InvalidMessage] = (400, 4400, "any", "retry", "stop"),
        [ControlErrors.UnknownType] = (null, null, null, null, null),
        [ControlErrors.TooLarge] = (413, 1009, "any", "retry", "stop"),
        [ControlErrors.Unauthorized] = (401, 4401, "service", "retry", "stop"),
        [ControlErrors.Forbidden] = (403, null, "service", "pending", "stop"),
        [ControlErrors.PolicyInvalid] = (403, null, "service", "pending", "stop"),
        [ControlErrors.TokenInvalid] = (403, null, "service", "pending", "stop"),
        [ControlErrors.ProofInvalid] = (400, null, "service", "pending", "stop"),
        [ControlErrors.NameTaken] = (409, null, "service", "pending", "stop"),
        [ControlErrors.NoFreeMachine] = (409, 4503, "service", "pending", "stop"),
        [ControlErrors.LockLost] = (409, null, "service", "pending", "stop"),
        [ControlErrors.MachineRevoked] = (410, 4410, "service", "parked", "stop"),
        [ControlErrors.MachinePending] = (null, 4403, "service", "pending", "stop"),
        [ControlErrors.MachineReleased] = (null, 4404, "service", "parked", "stop"),
        [ControlErrors.AuthTimeout] = (null, 4408, "service", "retry", "retry"),
        [ControlErrors.MachineDuplicate] = (null, 4409, "service", "retry", "retry"),
        [ControlErrors.RunnerBusy] = (null, 4423, "worker", null, "retry"),
        [ControlErrors.TooManyConnections] = (429, null, "service", "retry", "retry"),
        [ControlErrors.RateLimited] = (429, 4429, "service", "retry", "retry"),
        [ControlErrors.NotLeader] = (503, 1012, "service", "retry", "retry"),
        [ControlErrors.InternalError] = (500, 1011, "service", "retry", "retry"),
    };
}

/// <summary>The close codes a machine sends on its machine leg for reasons of its own, besides an error code's close
/// code (invalid_message, too_large) and the WebSocket frame rules' 1002 and 1007. No peer decides anything on them;
/// after each the machine backs off and connects again, except after a revoked message, when it is parked.</summary>
public static class MachineCloses
{
    /// <summary>Nothing (ping or message) received for SilenceTimeoutMs.</summary>
    public const int Silence = 1001;
    /// <summary>No welcome within WelcomeTimeoutMs of the upgrade.</summary>
    public const int WelcomeTimeout = 1001;
    /// <summary>The service stops.</summary>
    public const int Shutdown = 1001;
    /// <summary>The machine could not sign the challenge.</summary>
    public const int SigningFailed = 1011;
    /// <summary>After a revoked message on a connection where it had sent its auth.</summary>
    public const int AfterRevoked = 1000;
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
    /// <summary>Sent by a worker: the runner refused run.begin as busy.</summary>
    public const string RunnerBusy = "runner_busy";
    public const string TooManyConnections = "too_many_connections";
    public const string RateLimited = "rate_limited";
    public const string NotLeader = "not_leader";
    public const string InternalError = "internal_error";
}

/// <summary>What the protocol refuses. Field names where the problem is: a JSON field, a query parameter, a lowercase
/// header name, "x-rpa-run.&lt;field&gt;" inside the run metadata, or "$" for the text as a whole. The message never holds
/// a value that was given.</summary>
public sealed class ControlProtocolException : Exception
{
    /// <param name="hint">Optional advice for a person (fixed text, never a value that was given).</param>
    public ControlProtocolException(string code, string field, string? hint = null)
        : base($"{code}: {(field == "$" ? "the message" : field)} is not valid in {ControlProtocol.Name}{(hint is null ? "" : $" ({hint})")}")
    {
        Code = code;
        Field = field;
    }

    public string Code { get; }
    public string Field { get; }
}

/// <summary>Every format of rpa-control/1, from the pattern texts all three implementations share.</summary>
public static class ControlFormats
{
    /// <summary>The shared pattern texts (constants.json formats.*.pattern). "^" and "$" mark the start and the very end
    /// of the value.</summary>
    public static readonly IReadOnlyDictionary<string, string> Patterns = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["hex64"] = "^[0-9a-f]{64}$",
        ["channel"] = "^[0-9a-f]{32}$",
        ["machineId"] = "^[A-Za-z0-9_-]{1,64}$",
        ["name"] = "^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$",
        ["n8nId"] = "^[A-Za-z0-9_-]{1,64}$",
        ["version"] = @"^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:-[0-9A-Za-z.-]{1,40})?$",
        ["errorCode"] = "^[a-z][a-z0-9_]{0,63}$",
        ["waitMs"] = "^(?:0|[1-9][0-9]{0,6})$",
        ["audience"] = "^[a-z0-9][a-z0-9.-]{0,252}:[1-9][0-9]{0,4}$",
        ["feature"] = "^[a-z0-9-]{1,32}$",
        ["enumValue"] = "^[A-Za-z][A-Za-z0-9]{0,31}$",
        ["base64url"] = "^[A-Za-z0-9_-]*$",
        ["bearer"] = "^Bearer (rpa_ck_[A-Za-z0-9_-]{43})$",
        ["signatureAuthorization"] = "^RPA-Signature ([A-Za-z0-9_-]{1,64}) ([A-Za-z0-9_-]{86})$",
        ["dataPath"] = "^/v1/data/([0-9a-f]{32})$",
    };

    private static readonly Dictionary<string, Regex> Compiled = Patterns.ToDictionary(p => p.Key, p => ToRegex(p.Value), StringComparer.Ordinal);

    /// <summary>A shared pattern as a .NET Regex: "^...$" becomes "\A(?:...)\z", because "$" in .NET also matches before
    /// a final line break.</summary>
    internal static Regex ToRegex(string pattern)
    {
        if (!pattern.StartsWith('^') || !pattern.EndsWith('$')) throw new ArgumentException("a format is anchored at both ends", nameof(pattern));
        return new Regex($@"\A(?:{pattern[1..^1]})\z", RegexOptions.CultureInvariant);
    }

    internal static Regex Of(string format) => Compiled[format];

    /// <summary>Whether a value has a format of Patterns.</summary>
    public static bool Matches(string format, string? value) =>
        Compiled.TryGetValue(format, out var re) ? value is not null && re.IsMatch(value) : throw new ArgumentOutOfRangeException(nameof(format));

    internal static readonly Regex Hex64 = Of("hex64");
    internal static readonly Regex Channel = Of("channel");
    internal static readonly Regex MachineId = Of("machineId");
    internal static readonly Regex Name = Of("name");
    internal static readonly Regex N8nId = Of("n8nId");
    internal static readonly Regex Version = Of("version");
    internal static readonly Regex ErrorCode = Of("errorCode");
    internal static readonly Regex WaitMs = Of("waitMs");
    internal static readonly Regex Audience = Of("audience");
    internal static readonly Regex Feature = Of("feature");
    internal static readonly Regex EnumValue = Of("enumValue");
    internal static readonly Regex Base64Url = Of("base64url");
    internal static readonly Regex Bearer = Of("bearer");
    internal static readonly Regex SignatureAuthorization = Of("signatureAuthorization");
    internal static readonly Regex DataPath = Of("dataPath");
}

/// <summary>The sign-in modes a heartbeat names today (an open enumeration).</summary>
public static class HeartbeatModes
{
    public const string Unattended = "unattended";
    public const string AutoSignIn = "autoSignIn";
    public const string SignedIn = "signedIn";
    public static readonly IReadOnlyList<string> All = [Unattended, AutoSignIn, SignedIn];
}

/// <summary>The states of the bot user's Windows session a heartbeat names today (an open enumeration).</summary>
public static class HeartbeatSessions
{
    public const string Active = "active";
    public const string Disconnected = "disconnected";
    public const string SignedOut = "signedOut";
    public const string Other = "other";
    public static readonly IReadOnlyList<string> All = [Active, Disconnected, SignedOut, Other];
}

/// <summary>What a run through RPA Control is for, as the run metadata names it today (an open enumeration).</summary>
public static class RunModes
{
    public static readonly IReadOnlyList<string> All = ["run", "repair", "proof", "import", "try"];
}

/// <summary>An enrollment's status today (an open enumeration): any status but active counts as not active.</summary>
public static class EnrollStatuses
{
    public const string Active = "active";
    public const string Pending = "pending";
    public static readonly IReadOnlyList<string> All = [Active, Pending];
}

/// <summary>A message, request or answer of the protocol, as the JSON the fixtures compare.</summary>
public abstract record ControlValue
{
    public abstract JsonObject ToJsonNode();
    public string ToJson() => ToJsonNode().ToJsonString();

    internal static JsonArray? FeaturesNode(IReadOnlyList<string>? features) =>
        features is null ? null : new JsonArray(features.Select(f => (JsonNode?)JsonValue.Create(f)).ToArray());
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

/// <summary>The service accepted the machine's auth. Features: what the service supports beyond version 1, if it says.</summary>
public sealed record Welcome(string MachineId, string Name, string Pool, IReadOnlyList<string>? Features = null) : ServiceMessage
{
    public override string Type => "welcome";
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["type"] = Type, ["machineId"] = MachineId, ["name"] = Name, ["pool"] = Pool };
        if (Features is not null) o["features"] = FeaturesNode(Features);
        return o;
    }
}

/// <summary>Open a data channel. Offer: what RPA Control agreed for the channel (channelFeatures, and the channel secret
/// of a resumable channel), or null when the open has no channelFeatures and the channel runs as version 1 describes.
/// What the record prints leaves the secret out.</summary>
public sealed record OpenChannel(string Channel, string Nonce, ChannelOffer? Offer = null) : ServiceMessage
{
    public override string Type => "open";
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["type"] = Type, ["channel"] = Channel, ["nonce"] = Nonce };
        if (Offer is null) return o;
        o[ResumableFrames.ChannelFeaturesField] = FeaturesNode(Offer.ChannelFeatures);
        if (Offer.ChannelSecret is not null) o[ResumableFrames.ChannelSecretField] = Offer.ChannelSecret;
        return o;
    }
}

/// <summary>Open a resumable channel the machine holds again (ResumableChannel); a machine that does not hold it
/// ignores it.</summary>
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

public sealed record MachineAuth(string MachineId, string Signature) : MachineMessage
{
    public override string Type => "auth";
    public override JsonObject ToJsonNode() => new() { ["type"] = Type, ["machineId"] = MachineId, ["signature"] = Signature };
}

/// <summary>A heartbeat. Mode and Session are open enumerations (HeartbeatModes, HeartbeatSessions name today's
/// values); Channel is the data channel the machine holds, if any.</summary>
public sealed record Heartbeat(string Version, string Mode, string Session, bool Busy, string? Channel, string PolicyHash, IReadOnlyList<string>? Features = null) : MachineMessage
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
        if (Features is not null) o["features"] = FeaturesNode(Features);
        return o;
    }
}

/// <summary>The run metadata a worker declares (never verified).</summary>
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

/// <summary>What a worker receives after the 101 on /v1/connect, before the pass-through.</summary>
public sealed record WorkerReady(string Machine, string Channel, IReadOnlyList<string>? Features = null) : ControlValue
{
    public string Type => "ready";
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["type"] = Type, ["machine"] = Machine, ["channel"] = Channel };
        if (Features is not null) o["features"] = FeaturesNode(Features);
        return o;
    }
}

/// <summary>A worker's /v1/connect. TargetKind is machine, pool or resume (parsed; version 1 refuses it with 400). The
/// client key is not in ToJson, ToString, a JsonSerializer's output or a debugger's member list.</summary>
public sealed record ConnectRequest(
    string TargetKind, string Target, int WaitMs,
    [property: JsonIgnore, DebuggerBrowsable(DebuggerBrowsableState.Never)] string ClientKey,
    string? PolicyHash, RunMetadata Run) : ControlValue
{
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["target"] = new JsonObject { [TargetKind] = Target }, ["waitMs"] = WaitMs };
        if (PolicyHash is not null) o["policyHash"] = PolicyHash;
        o["run"] = Run.ToJsonNode();
        return o;
    }

    protected override bool PrintMembers(StringBuilder builder)
    {
        builder.Append("TargetKind = ").Append(TargetKind).Append(", Target = ").Append(Target).Append(", WaitMs = ").Append(WaitMs)
            .Append(", PolicyHash = ").Append(PolicyHash).Append(", Run = ").Append(Run);
        return true;
    }
}

public sealed record DataRequest(string Channel, string MachineId, string Signature) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["channel"] = Channel, ["machineId"] = MachineId, ["signature"] = Signature };
}

/// <summary>An enrollment's body. The token is not in ToJson, ToString, a JsonSerializer's output or a debugger's member
/// list; ControlMessages.EnrollBody writes the body as sent, token included.</summary>
public sealed record EnrollRequest(
    [property: JsonIgnore, DebuggerBrowsable(DebuggerBrowsableState.Never)] string Token,
    string Name, string PublicKey, string Proof, string? CurrentKeyProof) : ControlValue
{
    public override JsonObject ToJsonNode()
    {
        var o = new JsonObject { ["name"] = Name, ["publicKey"] = PublicKey, ["proof"] = Proof };
        if (CurrentKeyProof is not null) o["currentKeyProof"] = CurrentKeyProof;
        return o;
    }

    /// <summary>The body as sent: the token first, then the rest.</summary>
    internal JsonObject BodyNode()
    {
        var o = new JsonObject { ["token"] = Token };
        foreach (var (k, v) in ToJsonNode()) o[k] = v?.DeepClone();
        return o;
    }

    protected override bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Name = ").Append(Name).Append(", PublicKey = ").Append(PublicKey);
        return true;
    }
}

/// <summary>Status is an open enumeration: active, pending until an admin approves the machine, or one a later version
/// adds; anything but active counts as not active.</summary>
public sealed record EnrollAnswer(string MachineId, string Name, string Pool, string Status) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["machineId"] = MachineId, ["name"] = Name, ["pool"] = Pool, ["status"] = Status };
}

public sealed record ErrorAnswer(string Error, string Message) : ControlValue
{
    public override JsonObject ToJsonNode() => new() { ["error"] = Error, ["message"] = Message };
}

/// <summary>The parsers, and the builders for what a machine sends.</summary>
public static class ControlMessages
{
    private static readonly string[] Targets = ["machine", "pool", "resume"];
    private static readonly string[] QueryNames = ["machine", "pool", "resume", "waitMs"];
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    internal static ControlProtocolException Invalid(string field) => new(ControlErrors.InvalidMessage, field);

    // ---- JSON

    /// <summary>The JSON object of a message of at most maxBytes, or throws too_large or invalid_message at "$".</summary>
    private static JsonElement DecodeObject(string? text, int maxBytes = ControlProtocol.MaxControlMessageBytes)
    {
        if (text is null) throw Invalid("$");
        if (Encoding.UTF8.GetByteCount(text) > maxBytes) throw new ControlProtocolException(ControlErrors.TooLarge, "$");
        if (!WellFormed(text)) throw Invalid("$");
        JsonElement root;
        try
        {
            using var document = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = ControlProtocol.MaxJsonDepth + 1 });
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

    private static bool Bool(JsonElement obj, string name)
    {
        if (!TryField(obj, name, out var v) || v.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) throw Invalid(name);
        return v.GetBoolean();
    }

    /// <summary>An optional features list: at most MaxFeatures tokens of the feature format.</summary>
    private static IReadOnlyList<string>? Features(JsonElement obj)
    {
        if (!TryField(obj, "features", out var v)) return null;
        if (v.ValueKind != JsonValueKind.Array || v.GetArrayLength() > ControlProtocol.MaxFeatures) throw Invalid("features");
        var list = new List<string>();
        foreach (var item in v.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String || !ControlFormats.Feature.IsMatch(item.GetString()!)) throw Invalid("features");
            list.Add(item.GetString()!);
        }
        return list.AsReadOnly();
    }

    private static string TypeOf(JsonElement obj, string[] known)
    {
        var type = Str(obj, "type", _ => true);
        return known.Contains(type, StringComparer.Ordinal) ? type : throw new ControlProtocolException(ControlErrors.UnknownType, "type");
    }

    private static bool IsBotName(string s)
    {
        if (s.Length is < 1 or > ControlProtocol.MaxBotNameChars) return false;
        foreach (var c in s)
            foreach (var (from, to) in ControlProtocol.BotNameRefused)
                if (c >= from && c <= to) return false;
        return true;
    }

    private static int? RunVersion(JsonElement obj)
    {
        if (!TryField(obj, "version", out var v)) return null;
        // A JSON number whose value is a whole number in range, however it is written (3, 3.0, 3e0), as JSON.parse reads it.
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetDouble(out var d) || !double.IsFinite(d) || d != Math.Floor(d) || d is < 1 or > ControlProtocol.MaxRunVersion)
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
            "welcome" => ReadWelcome(m),
            "open" => new OpenChannel(Str(m, "channel", ControlFormats.Channel), Str(m, "nonce", ControlFormats.Hex64), ReadOffer(m)),
            "resume" => new ResumeChannel(Str(m, "channel", ControlFormats.Channel), Str(m, "nonce", ControlFormats.Hex64)),
            _ => new Revoked(),
        };
    }

    /// <summary>The channelFeatures and channelSecret of an open (ResumableFrames.ParseChannelOffer), or null without
    /// either: a channel as version 1 describes it. One that does not follow the table makes the open invalid_message.</summary>
    private static ChannelOffer? ReadOffer(JsonElement m)
    {
        var fields = new JsonObject();
        foreach (var name in new[] { ResumableFrames.ChannelFeaturesField, ResumableFrames.ChannelSecretField })
            if (TryField(m, name, out var value)) fields[name] = JsonNode.Parse(value.GetRawText());
        if (fields.Count == 0) return null;
        try
        {
            return ResumableFrames.ParseChannelOffer(fields, resume: false);
        }
        catch (ResumableChannelException e)
        {
            throw Invalid(e.Field);
        }
    }

    private static Challenge ReadChallenge(JsonElement m)
    {
        Str(m, "protocol", s => s == ControlProtocol.Name);
        return new Challenge(Str(m, "nonce", ControlFormats.Hex64));
    }

    private static Welcome ReadWelcome(JsonElement m)
    {
        var machineId = Str(m, "machineId", ControlFormats.MachineId);
        var name = Str(m, "name", ControlFormats.Name);
        var pool = Str(m, "pool", ControlFormats.Name);
        return new Welcome(machineId, name, pool, Features(m));
    }

    /// <summary>What the service receives on the machine leg. Before authentication (authenticated false) the message
    /// is at most MaxPreAuthMessageBytes and must be an auth; after it, at most MaxControlMessageBytes and a heartbeat.
    /// A known type in the wrong place is invalid_message at "type".</summary>
    public static MachineMessage ParseMachineMessage(string? text, bool authenticated = false)
    {
        var m = DecodeObject(text, authenticated ? ControlProtocol.MaxControlMessageBytes : ControlProtocol.MaxPreAuthMessageBytes);
        var type = TypeOf(m, ["auth", "heartbeat"]);
        if ((type == "auth") == authenticated) throw Invalid("type");
        if (type == "auth") return new MachineAuth(Str(m, "machineId", ControlFormats.MachineId), Str(m, "signature", ControlSignatures.IsSignature));
        var version = Str(m, "version", ControlFormats.Version);
        Str(m, "protocol", s => s == ControlProtocol.Name);
        var mode = Str(m, "mode", ControlFormats.EnumValue);
        var session = Str(m, "session", ControlFormats.EnumValue);
        var busy = Bool(m, "busy");
        var channel = OptionalStr(m, "channel", ControlFormats.Channel.IsMatch);
        var policyHash = Str(m, "policyHash", ControlFormats.Hex64);
        return new Heartbeat(version, mode, session, busy, channel, policyHash, Features(m));
    }

    // ---- worker leg

    /// <summary>The run metadata a worker sends (the JSON inside X-RPA-Run). Declared by the worker, never verified.</summary>
    public static RunMetadata ParseRunMetadata(string? text)
    {
        var r = DecodeObject(text);
        var workflowId = Str(r, "workflowId", ControlFormats.N8nId);
        var executionId = Str(r, "executionId", ControlFormats.N8nId);
        var mode = Str(r, "mode", ControlFormats.EnumValue);
        var bot = OptionalStr(r, "bot", IsBotName);
        var version = RunVersion(r);
        var hash = Str(r, "hash", ControlFormats.Hex64);
        return new RunMetadata(workflowId, executionId, mode, bot, version, hash, OptionalStr(r, "keyFingerprint", ControlFormats.Hex64.IsMatch));
    }

    /// <summary>What a worker receives on /v1/connect after the 101, before the pass-through: ready.</summary>
    public static WorkerReady ParseWorkerMessage(string? text)
    {
        var m = DecodeObject(text);
        TypeOf(m, ["ready"]);
        var machine = Str(m, "machine", ControlFormats.Name);
        var channel = Str(m, "channel", ControlFormats.Channel);
        return new WorkerReady(machine, channel, Features(m));
    }

    /// <summary>A header by its lowercase name; header names are compared in ASCII without case. A header given more
    /// than once is refused: unauthorized for Authorization, invalid_message at the header otherwise.</summary>
    private static string? Header(IReadOnlyDictionary<string, string> headers, string lower)
    {
        string? found = null;
        foreach (var (k, v) in headers)
        {
            if (v is null || AsciiLower(k) != lower) continue;
            if (found is not null) throw lower == "authorization" ? new ControlProtocolException(ControlErrors.Unauthorized, lower) : Invalid(lower);
            found = v;
        }
        return found;
    }

    internal static string AsciiLower(string s) => string.Create(s.Length, s, (span, src) =>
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

    /// <summary>The client key of a request (Authorization: Bearer rpa_ck_..., the scheme case-sensitive), or throws
    /// unauthorized. The service looks the key up before it parses anything else of the request.</summary>
    public static string ParseClientKey(IReadOnlyDictionary<string, string> headers)
    {
        var bearer = ControlFormats.Bearer.Match(Header(headers, "authorization") ?? "");
        if (!bearer.Success || !ControlSignatures.IsSecret(SecretKinds.ClientKey, bearer.Groups[1].Value)) throw new ControlProtocolException(ControlErrors.Unauthorized, "authorization");
        return bearer.Groups[1].Value;
    }

    /// <summary>A worker's upgrade request to /v1/connect: the query without "?" (values taken as written, never
    /// percent-decoded; a parameter this version does not know is ignored, with or without "=") and the headers.
    /// Checked in this order: Authorization (unauthorized), the query, the target, waitMs, X-RPA-Policy-Hash, X-RPA-Run.
    /// resume is parsed; a service that does not support resuming (version 1) refuses it with 400 invalid_message.</summary>
    public static ConnectRequest ParseConnectRequest(string? query, IReadOnlyDictionary<string, string> headers)
    {
        var clientKey = ParseClientKey(headers);
        var q = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var part in (query ?? "").Split('&'))
        {
            if (part.Length == 0) continue;
            var at = part.IndexOf('=', StringComparison.Ordinal);
            var name = at < 0 ? part : part[..at];
            if (!QueryNames.Contains(name, StringComparer.Ordinal)) continue;
            if (at < 0 || !q.TryAdd(name, part[(at + 1)..])) throw Invalid(name);
        }
        var given = Targets.Where(q.ContainsKey).ToArray();
        if (given.Length != 1) throw Invalid("target");
        var kind = given[0];
        if (!(kind == "resume" ? ControlFormats.Channel : ControlFormats.Name).IsMatch(q[kind])) throw Invalid(kind);
        var waitMs = ControlProtocol.DefaultWaitMs;
        if (q.TryGetValue("waitMs", out var wait))
        {
            if (!ControlFormats.WaitMs.IsMatch(wait) || int.Parse(wait, System.Globalization.CultureInfo.InvariantCulture) > ControlProtocol.MaxWaitMs) throw Invalid("waitMs");
            waitMs = int.Parse(wait, System.Globalization.CultureInfo.InvariantCulture);
        }
        var policyHash = Header(headers, "x-rpa-policy-hash");
        if (policyHash is not null && !ControlFormats.Hex64.IsMatch(policyHash)) throw Invalid("x-rpa-policy-hash");
        var run = RunHeader(Header(headers, "x-rpa-run"));
        return new ConnectRequest(kind, q[kind], waitMs, clientKey, policyHash, run);
    }

    /// <summary>A machine's upgrade request for a data channel: the request path (no query) and the headers.</summary>
    public static DataRequest ParseDataRequest(string? path, IReadOnlyDictionary<string, string> headers)
    {
        var auth = ControlFormats.SignatureAuthorization.Match(Header(headers, "authorization") ?? "");
        if (!auth.Success || !ControlSignatures.IsSignature(auth.Groups[2].Value)) throw new ControlProtocolException(ControlErrors.Unauthorized, "authorization");
        var m = ControlFormats.DataPath.Match(path ?? "");
        if (!m.Success) throw Invalid("channel");
        return new DataRequest(m.Groups[1].Value, auth.Groups[1].Value, auth.Groups[2].Value);
    }

    // ---- enrollment and errors

    public static EnrollRequest ParseEnrollRequest(string? text)
    {
        var r = DecodeObject(text);
        var token = Str(r, "token", t => ControlSignatures.IsSecret(SecretKinds.EnrollmentToken, t));
        var name = Str(r, "name", ControlFormats.Name);
        var publicKey = Str(r, "publicKey", ControlSignatures.IsPublicKey);
        var proof = Str(r, "proof", ControlSignatures.IsSignature);
        return new EnrollRequest(token, name, publicKey, proof, OptionalStr(r, "currentKeyProof", ControlSignatures.IsSignature));
    }

    /// <summary>The 200 answer to an enrollment. A status other than active counts as not active.</summary>
    public static EnrollAnswer ParseEnrollAnswer(string? text)
    {
        var a = DecodeObject(text);
        var machineId = Str(a, "machineId", ControlFormats.MachineId);
        var name = Str(a, "name", ControlFormats.Name);
        var pool = Str(a, "pool", ControlFormats.Name);
        return new EnrollAnswer(machineId, name, pool, Str(a, "status", ControlFormats.EnumValue));
    }

    /// <summary>The JSON body of every refusal over HTTP. A code this version does not know is kept as it is. A body that
    /// is not one (a proxy's error page) throws like any other: a caller then goes by the HTTP status alone.</summary>
    public static ErrorAnswer ParseErrorAnswer(string? text)
    {
        var a = DecodeObject(text);
        return new ErrorAnswer(Str(a, "error", ControlFormats.ErrorCode), Str(a, "message", s => s.Length <= ControlProtocol.MaxErrorMessageChars));
    }

    // ---- what a machine sends: each built, then read back by its parser, so nothing invalid leaves

    /// <summary>The JSON text of a value to send. A string that is not well-formed UTF-16 (a lone surrogate) cannot be
    /// written as JSON (.NET's writer would put U+FFFD in its place): it is the protocol's invalid_message at "$", as the
    /// parsers say of such a text.</summary>
    private static string Written(ControlValue value) => Written(value.ToJsonNode());

    private static string Written(JsonNode node)
    {
        if (!AllWellFormed(node)) throw Invalid("$");
        try
        {
            return node.ToJsonString();
        }
        catch (Exception e) when (e is InvalidOperationException or ArgumentException or EncoderFallbackException)
        {
            throw Invalid("$");
        }
    }

    private static bool AllWellFormed(JsonNode? node) => node switch
    {
        JsonObject o => o.All(p => WellFormed(p.Key) && AllWellFormed(p.Value)),
        JsonArray a => a.All(AllWellFormed),
        JsonValue v => !v.TryGetValue<string>(out var s) || WellFormed(s),
        _ => true,
    };

    public static string AuthMessage(string machineId, string signature)
    {
        var text = Written(new MachineAuth(machineId, signature));
        ParseMachineMessage(text, authenticated: false);
        return text;
    }

    public static string HeartbeatMessage(string version, string mode, string session, bool busy, string? channel, string policyHash, IReadOnlyList<string>? features = null)
    {
        var text = Written(new Heartbeat(version, mode, session, busy, channel, policyHash, features));
        ParseMachineMessage(text, authenticated: true);
        return text;
    }

    public static string EnrollBody(string token, string name, string publicKey, string proof, string? currentKeyProof = null)
    {
        var text = Written(new EnrollRequest(token, name, publicKey, proof, currentKeyProof).BodyNode());
        ParseEnrollRequest(text);
        return text;
    }

    /// <summary>The Authorization value of a data channel request.</summary>
    public static string DataAuthorization(string machineId, string signature)
    {
        if (!ControlFormats.MachineId.IsMatch(machineId)) throw Invalid("machineId");
        if (!ControlSignatures.IsSignature(signature)) throw Invalid("signature");
        return $"RPA-Signature {machineId} {signature}";
    }

    /// <summary>The path of a data channel.</summary>
    public static string DataPathOf(string channel) => ControlFormats.Channel.IsMatch(channel) ? ControlProtocol.DataPathPrefix + channel : throw Invalid("channel");

    /// <summary>The close code and reason a connection is ended with for an error code (the reason is the code).</summary>
    public static (int Code, string Reason) CloseFor(string code) =>
        ControlProtocol.Errors.TryGetValue(code, out var e) && e.Close is { } close ? (close, code) : throw Invalid("code");

    /// <summary>Machine, pool and queue names are compared without ASCII case (A to Z only): the key to compare them by.</summary>
    public static string NameKey(string name) => AsciiLower(name);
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

    /// <summary>The prefix names P-256: another curve with an OID of the same length (SM2) would otherwise be a 91-byte key too.</summary>
    private static readonly byte[] P256SpkiPrefix = Convert.FromHexString("3059301306072a8648ce3d020106082a8648ce3d03010703420004");
    private static readonly BigInteger P = BigInteger.Parse("0ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture);
    private static readonly BigInteger B = BigInteger.Parse("05ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>What each purpose signs after the protocol and the purpose, in order (constants.json purposes).</summary>
    public static readonly IReadOnlyDictionary<string, IReadOnlyList<string>> Purposes = new Dictionary<string, IReadOnlyList<string>>(StringComparer.Ordinal)
    {
        [Machine] = ["audience", "machineId", "nonce"],
        [Data] = ["audience", "machineId", "channel", "nonce"],
        [Enroll] = ["audience", "name", "publicKey", "tokenHash"],
        [EnrollCurrentKey] = ["audience", "name", "publicKey", "tokenHash"],
    };

    /// <summary>How each field of a signed text is checked.</summary>
    private static readonly Dictionary<string, Func<string, bool>> SignedFields = new(StringComparer.Ordinal)
    {
        ["audience"] = ControlFormats.Audience.IsMatch,
        ["machineId"] = ControlFormats.MachineId.IsMatch,
        ["nonce"] = ControlFormats.Hex64.IsMatch,
        ["channel"] = ControlFormats.Channel.IsMatch,
        ["name"] = ControlFormats.Name.IsMatch,
        ["publicKey"] = IsPublicKey,
        ["tokenHash"] = ControlFormats.Hex64.IsMatch,
    };

    /// <summary>The exact text a machine signs: lines joined by "\n" (no line break at the end): the protocol, the
    /// purpose, then the purpose's fields, the first being the audience: the host the machine dialled. No field can hold
    /// a line break.</summary>
    public static string SignedText(string purpose, IReadOnlyDictionary<string, string>? fields)
    {
        if (!Purposes.TryGetValue(purpose, out var names)) throw ControlMessages.Invalid("purpose");
        if (fields is null) throw ControlMessages.Invalid("fields");
        var values = names.Select(n => fields.TryGetValue(n, out var v) && v is not null && SignedFields[n](v) ? v : throw ControlMessages.Invalid(n)).ToList();
        return string.Join('\n', new[] { ControlProtocol.Name, purpose }.Concat(values));
    }

    public static string MachineText(string audience, string machineId, string nonce) =>
        SignedText(Machine, new Dictionary<string, string> { ["audience"] = audience, ["machineId"] = machineId, ["nonce"] = nonce });

    public static string DataText(string audience, string machineId, string channel, string nonce) =>
        SignedText(Data, new Dictionary<string, string> { ["audience"] = audience, ["machineId"] = machineId, ["channel"] = channel, ["nonce"] = nonce });

    public static string EnrollText(string audience, string name, string publicKey, string tokenHash, bool currentKey = false) =>
        SignedText(currentKey ? EnrollCurrentKey : Enroll, new Dictionary<string, string>
        {
            ["audience"] = audience, ["name"] = name, ["publicKey"] = publicKey, ["tokenHash"] = tokenHash,
        });

    private const string AudienceHint = "give RPA Control a host name with https or wss, such as https://rpa.example.com";
    private static readonly Regex UrlParts = new(@"\A([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)(?:[/?#].*)?\z", RegexOptions.CultureInvariant | RegexOptions.Singleline);
    private static readonly Regex Authority = new(@"\A([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?\z", RegexOptions.CultureInvariant);
    private static readonly Regex HostName = new(@"\A(?=.{1,253}\z)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\z", RegexOptions.CultureInvariant | RegexOptions.Singleline);
    /// <summary>A last label a URL parser reads as a number: decimal, or hex written 0x (0x alone included).</summary>
    private static readonly Regex NumericLabel = new(@"\A(?:0[xX][0-9A-Fa-f]*|[0-9]+)\z", RegexOptions.CultureInvariant);
    private static readonly Regex DottedQuad = new(@"\A(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\z", RegexOptions.CultureInvariant);

    /// <summary>The audience a machine signs for RPA Control's public URL (from its connection settings, never from an
    /// answer): the host as written (lowercased, one trailing dot removed), ":", and the port, always written (443 for
    /// https and wss, 80 for http and ws when the URL has none). The scheme is https or wss; http and ws only for
    /// localhost and 127.0.0.1. Refused: an IPv6 literal, a user name or password, a backslash, white space or a control
    /// character, a URL without "//", a host with anything but letters, digits, hyphens and dots (an international name
    /// in its punycode form), a host whose last label is a number (decimal, or hex as 0x...) unless it is four decimal
    /// numbers, any other scheme. Read as text, not with
    /// Uri, so every implementation derives the same audience.</summary>
    public static string AudienceOf(string url)
    {
        ControlProtocolException Refuse() => new(ControlErrors.InvalidMessage, "audience", AudienceHint);
        if (url is null || url.Any(c => c <= '\u0020' || c == '\u007f' || c == '\\')) throw Refuse();
        var m = UrlParts.Match(url);
        if (!m.Success) throw Refuse();
        var scheme = ControlMessages.AsciiLower(m.Groups[1].Value);
        var authority = Authority.Match(m.Groups[2].Value);
        if (!authority.Success) throw Refuse();
        var host = ControlMessages.AsciiLower(authority.Groups[1].Value);
        if (host.EndsWith('.')) host = host[..^1];
        if (!HostName.IsMatch(host)) throw Refuse();
        // A URL parser reads a host whose last label is a number (decimal, or hex as 0x...) as an IPv4 address:
        // 0x7f000001 connects to 127.0.0.1. The audience is signed, so it must be the host dialled.
        var last = host[(host.LastIndexOf('.') + 1)..];
        if (NumericLabel.IsMatch(last) && !DottedQuad.IsMatch(host)) throw Refuse();
        var local = host is "localhost" or "127.0.0.1";
        if (!(scheme is "https" or "wss" || (local && scheme is "http" or "ws"))) throw Refuse();
        int port;
        if (!authority.Groups[2].Success) port = scheme is "https" or "wss" ? 443 : 80;
        else
        {
            var digits = authority.Groups[2].Value;
            if (digits[0] == '0') throw Refuse();
            port = int.Parse(digits, System.Globalization.CultureInfo.InvariantCulture);
            if (port > 65535) throw Refuse();
        }
        var audience = $"{host}:{port}";
        return ControlFormats.Audience.IsMatch(audience) ? audience : throw Refuse();
    }

    /// <summary>The audience of a URL as it was written (Uri.OriginalString): see AudienceOf(string).</summary>
    public static string AudienceOf(Uri service) => AudienceOf(service.OriginalString);

    /// <summary>Whether the signature is the key's signature of the text. Malformed input is false, never an exception.</summary>
    public static bool Verify(string? publicKey, string? text, string? signature)
    {
        if (publicKey is null || text is null || !IsPublicKey(publicKey) || Base64Url(signature, ControlProtocol.SignatureBytes) is not { } sig) return false;
        try
        {
            using var key = ECDsa.Create();
            key.ImportSubjectPublicKeyInfo(Base64Url(publicKey, ControlProtocol.PublicKeyBytes)!, out _);
            return key.VerifyData(Encoding.UTF8.GetBytes(text), sig, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation);
        }
        catch (Exception e) when (e is CryptographicException or ArgumentException or EncoderFallbackException)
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

    /// <summary>SHA-256 of a public key's SubjectPublicKeyInfo DER, lowercase hex: the run metadata's keyFingerprint.</summary>
    public static string KeyFingerprint(string publicKey) =>
        IsPublicKey(publicKey) ? Convert.ToHexString(SHA256.HashData(Base64Url(publicKey, ControlProtocol.PublicKeyBytes)!)).ToLowerInvariant() : throw ControlMessages.Invalid("publicKey");

    /// <summary>A secret of a kind (SecretKinds) as given, or throws invalid_message at "secret" (or "kind").</summary>
    public static string ParseSecret(string kind, string? secret)
    {
        if (!ControlProtocol.SecretPrefixes.ContainsKey(kind)) throw ControlMessages.Invalid("kind");
        return secret is not null && IsSecret(kind, secret) ? secret : throw ControlMessages.Invalid("secret");
    }

    /// <summary>How secrets are stored and compared: SHA-256 of the whole text (prefix included), lowercase hex.</summary>
    public static string SecretHash(string secret) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();

    public static string NewNonce() => Convert.ToHexString(RandomNumberGenerator.GetBytes(ControlProtocol.NonceBytes)).ToLowerInvariant();

    internal static bool IsSecret(string kind, string s) =>
        ControlProtocol.SecretPrefixes.TryGetValue(kind, out var prefix) && s.StartsWith(prefix, StringComparison.Ordinal)
        && Base64Url(s[prefix.Length..], ControlProtocol.SecretBytes) is not null;

    internal static bool IsSignature(string s) => Base64Url(s, ControlProtocol.SignatureBytes) is not null;

    /// <summary>An uncompressed P-256 point in SubjectPublicKeyInfo DER, with both coordinates below p and on the curve.</summary>
    internal static bool IsPublicKey(string s)
    {
        if (Base64Url(s, ControlProtocol.PublicKeyBytes) is not { } raw || !raw.AsSpan(0, P256SpkiPrefix.Length).SequenceEqual(P256SpkiPrefix)) return false;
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
        if (!ControlFormats.Base64Url.IsMatch(text) || text.Length % 4 == 1) return null;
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

/// <summary>What a machine's connector or a worker does when a connection ends or is refused, and how long it waits.</summary>
public static class ControlReconnect
{
    public const string Retry = "retry";
    public const string Pending = "pending";
    /// <summary>A machine only: connect again after ParkedRetryMs plus a random part of it, keeping its key and its
    /// enrollment, and report that it is parked until its next welcome.</summary>
    public const string Parked = "parked";
    /// <summary>A worker only: the run fails and the worker does not connect again by itself.</summary>
    public const string Stop = "stop";

    /// <summary>The code of each close code the table knows (the close codes are unique).</summary>
    private static readonly Dictionary<int, string> CodeOfClose = ControlProtocol.Errors
        .Where(e => e.Value.Close is not null).ToDictionary(e => e.Value.Close!.Value, e => e.Key);

    /// <summary>retry (back off, then connect again), pending (connect again after PendingRetryMs plus up to
    /// RetryJitterPercent of it), parked (a machine only: connect again after ParkedRetryMs plus up to RetryJitterPercent
    /// of it) or stop (a worker only). Fed only with what the peer sent, never with a close the caller sent itself. side
    /// is "machine" or "worker"; code the error code (the JSON body's error, or the close reason); status the HTTP status;
    /// closeCode the WebSocket close code; ready: the worker had its ready; authSent: the machine had sent its auth on that
    /// connection. The code's row of ControlProtocol.Errors decides; without a usable code, the row of a close code the
    /// table knows; without either, the class (the status, or a close code 4000 to 4999 as the status it ends in; any
    /// status below 400 retries). Nothing stops a machine for good: in version 1 RPA Control's answers are authenticated
    /// by TLS only. A machine is parked only by a close after its auth whose code decides machine_revoked or
    /// machine_released. An HTTP refusal (status) never parks a machine, whatever its body: the upgrade carries no
    /// credential, so anything on the path (a TLS-inspecting proxy, a cache) could give every machine that answer; it is
    /// at most pending, as is a proxy's 4xx. A worker after ready stops (the outcome of the run is unknown) unless the code
    /// is runner_busy, which it passes only when the runner refused run.begin before any step.</summary>
    public static string Action(string side, string? code = null, int? status = null, int? closeCode = null, bool ready = false, bool authSent = false)
    {
        if (side is not ("machine" or "worker")) throw ControlMessages.Invalid("side");
        if (side == "worker" && ready) return code == ControlErrors.RunnerBusy ? Retry : Stop;
        string? known = code is not null && ControlProtocol.Errors.ContainsKey(code) ? code
            : closeCode is { } cc && CodeOfClose.TryGetValue(cc, out var byClose) ? byClose
            : null;
        var row = known is null ? null : side == "machine" ? ControlProtocol.Errors[known].Machine : ControlProtocol.Errors[known].Worker;
        if (row == Parked) return status is null && closeCode is not null && authSent ? Parked : Pending;
        if (row is not null) return row;
        var klass = status ?? (closeCode is >= 4000 and <= 4999 ? closeCode - 4000 : null);
        if (klass is null || klass == 429 || klass is >= 500 and <= 599) return Retry;
        if (klass is >= 400 and <= 499) return side == "machine" ? Pending : Stop;
        return Retry;
    }

    /// <summary>How long to wait before the next attempt, from one random number per wait (0 &lt;= random &lt; 1). retry:
    /// full jitter, random times min(BackoffMaxMs, BackoffInitialMs * 2^attempt), attempt counting from 0 (it starts again
    /// only after the leg stayed authenticated for StableAfterMs); pending: PendingRetryMs plus random times half of it
    /// (60 s to just under 90 s); parked: ParkedRetryMs plus random times half of it (60 to just under 90 minutes). A
    /// Retry-After the answer carried (any refusal), read as at most MaxRetryAfterSeconds, decides when it is longer than
    /// that wait: the wait is then a random time from it up to (not including) 1.5 times it. Whole milliseconds, rounded
    /// down; always under 1.5 times MaxRetryAfterSeconds (90 minutes), so no answer keeps a machine away longer and
    /// Task.Delay takes the result.</summary>
    public static long DelayMs(string action, int attempt, double random, long? retryAfterSeconds = null)
    {
        if (action is not (Retry or Pending or Parked)) throw ControlMessages.Invalid("action");
        if (attempt < 0) throw ControlMessages.Invalid("attempt");
        if (!(random >= 0 && random < 1)) throw ControlMessages.Invalid("random");
        var ceiling = Math.Min(ControlProtocol.BackoffMaxMs, ControlProtocol.BackoffInitialMs * Math.Pow(2, Math.Min(attempt, 30)));
        var wait = action switch
        {
            Parked => Jittered(ControlProtocol.ParkedRetryMs, random),
            Pending => Jittered(ControlProtocol.PendingRetryMs, random),
            _ => (long)Math.Floor(random * ceiling),
        };
        long asked = retryAfterSeconds is > 0 ? Math.Min(retryAfterSeconds.Value, ControlProtocol.MaxRetryAfterSeconds) * 1000L : 0;
        return asked > wait ? Jittered(asked, random) : wait;
    }

    /// <summary>A one-shot request (a data channel's open after open or resume, an enrollment) that RPA Control answered
    /// with HTTP status, elapsedMs after its first try on the machine's monotonic clock, with limitMs for all its tries
    /// (OpenTimeoutMs for a data channel, ConnectTimeoutMs for an enrollment): how long to wait before sending it again
    /// on a new connection, or null to stop. Only 503 not_leader is tried again (the connection reached the replica that
    /// does not lead, and a new one may reach the leader; nothing was spent or kept), after NotLeaderRetryMs plus up to
    /// RetryJitterPercent of it, while the next try starts before limitMs; Retry-After is not waited for. bodyRead: the
    /// client read the answer's body, and code is its error code (null when it has none); a client that cannot read it
    /// (a WebSocket upgrade, where .NET gives the status only) goes by the status alone, 503 being not_leader's only.
    /// Any other answer stops.</summary>
    public static long? NotLeaderAgainMs(int status, long elapsedMs, long limitMs, double random, bool bodyRead = false, string? code = null)
    {
        if (status is < 100 or > 599) throw ControlMessages.Invalid("status");
        if (elapsedMs < 0) throw ControlMessages.Invalid("elapsedMs");
        if (limitMs <= 0) throw ControlMessages.Invalid("limitMs");
        if (!(random >= 0 && random < 1)) throw ControlMessages.Invalid("random");
        if (status != 503 || (bodyRead && code != ControlErrors.NotLeader)) return null;
        var wait = Jittered(ControlProtocol.NotLeaderRetryMs, random);
        return elapsedMs + wait < limitMs ? wait : null;
    }

    /// <summary>The leader backoff, for an answer that says the leader is elsewhere (a worker's resume; a machine leg
    /// refused with 503 not_leader or closed 1012 not_leader): full jitter, random times min(ResumeBackoffMaxMs,
    /// ResumeBackoffInitialMs * 2^attempt), attempt counting from 0, whole milliseconds rounded down; a Retry-After
    /// (whole seconds, already read as at most MaxRetryAfterSeconds) is its floor.</summary>
    public static long LeaderBackoffMs(int attempt, double random, long? retryAfterSeconds = null)
    {
        if (attempt < 0) throw ControlMessages.Invalid("attempt");
        if (!(random >= 0 && random < 1)) throw ControlMessages.Invalid("random");
        var cap = Math.Min(ResumableFrames.ResumeBackoffMaxMs, ResumableFrames.ResumeBackoffInitialMs * Math.Pow(2, Math.Min(attempt, 30)));
        var wait = (long)Math.Floor(random * cap);
        long floor = retryAfterSeconds is > 0 ? retryAfterSeconds.Value * 1000L : 0;
        return Math.Max(wait, floor);
    }

    /// <summary>ms lengthened by a random 0 to RetryJitterPercent of it: from ms up to (not including) 1.5 times ms.</summary>
    private static long Jittered(long ms, double random) => ms + (long)Math.Floor(random * (ms * ControlProtocol.RetryJitterPercent / 100));

    /// <summary>The Retry-After of an answer, from the values of all its Retry-After headers in order: whole seconds (the
    /// digits 0 to 9 only, spaces and tabs around them allowed), above MaxRetryAfterSeconds read as MaxRetryAfterSeconds;
    /// null when there is none, when it has any other form (an HTTP date, a fraction, a list), or when the answer has two
    /// or more Retry-After headers (something on the path added one, so neither can be trusted).</summary>
    public static long? RetryAfterSeconds(IReadOnlyList<string>? values)
    {
        if (values is null || values.Any(v => v is null)) throw ControlMessages.Invalid("values");
        if (values.Count != 1) return null;
        var digits = values[0].Trim(' ', '\t');
        if (digits.Length == 0 || !digits.All(c => c is >= '0' and <= '9')) return null;
        var significant = digits.TrimStart('0');
        if (significant.Length == 0) return 0;
        return significant.Length > 4 ? ControlProtocol.MaxRetryAfterSeconds : Math.Min(long.Parse(significant, System.Globalization.CultureInfo.InvariantCulture), ControlProtocol.MaxRetryAfterSeconds);
    }
}
