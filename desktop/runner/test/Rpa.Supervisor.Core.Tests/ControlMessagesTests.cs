using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The rpa-control/1 contract in C#: every fixture in images/control/protocol/fixtures (linked into the test
/// output as control-fixtures) gives what it says, as it does in RPA Control (Node) and the engine (TypeScript).</summary>
public sealed class ControlMessagesTests
{
    private static readonly string FixtureDir = Path.Combine(AppContext.BaseDirectory, "control-fixtures");

    private static JsonObject Fixture(string name) => JsonNode.Parse(File.ReadAllText(Path.Combine(FixtureDir, name)))!.AsObject();

    private static readonly string[] Files =
    [
        "connect-answer.json", "connect-request.json", "data-request.json", "enroll-answer.json", "enroll-request.json",
        "error-answer.json", "from-machine.json", "from-service.json", "run-metadata.json", "secrets.json", "signatures.json",
    ];

    public static TheoryData<string, int, string> Cases()
    {
        var data = new TheoryData<string, int, string>();
        foreach (var file in Files)
        {
            var cases = Fixture(file)["cases"]!.AsArray();
            for (var i = 0; i < cases.Count; i++) data.Add(file, i, cases[i]!["name"]!.GetValue<string>());
        }
        return data;
    }

    [Fact]
    public void Every_fixture_file_is_run()
    {
        var present = Directory.GetFiles(FixtureDir, "*.json").Select(f => Path.GetFileName(f)).Where(f => f != "constants.json").Order(StringComparer.Ordinal);
        Assert.Equal(Files.Order(StringComparer.Ordinal), present);
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void Every_fixture_gives_what_it_says(string file, int index, string name)
    {
        var c = Fixture(file)["cases"]!.AsArray()[index]!.AsObject();
        var actual = Run(file, c);
        var expected = c["expect"];
        Assert.True(Same(expected, actual), $"{file} \"{name}\": expected {expected?.ToJsonString()}, got {actual.ToJsonString()}");
    }

    private static string TextOf(JsonObject c) => c.ContainsKey("text") ? c["text"]!.GetValue<string>() : c["message"]!.ToJsonString();

    private static Dictionary<string, string> Headers(JsonObject c) =>
        c["headers"]!.AsObject().ToDictionary(p => p.Key, p => p.Value!.GetValue<string>());

    private static JsonNode Outcome(Func<JsonNode> parse)
    {
        try
        {
            return new JsonObject { ["value"] = parse() };
        }
        catch (ControlProtocolException e)
        {
            return new JsonObject { ["error"] = new JsonObject { ["code"] = e.Code, ["field"] = e.Field } };
        }
    }

    private static JsonNode Run(string file, JsonObject c) => file switch
    {
        "from-service.json" => Outcome(() => ControlMessages.ParseServiceMessage(TextOf(c)).ToJsonNode()),
        "from-machine.json" => Outcome(() => ControlMessages.ParseMachineMessage(TextOf(c)).ToJsonNode()),
        "run-metadata.json" => Outcome(() => ControlMessages.ParseRunMetadata(TextOf(c)).ToJsonNode()),
        "connect-request.json" => Outcome(() => ControlMessages.ParseConnectRequest(c["query"]!.GetValue<string>(), Headers(c)).ToJsonNode()),
        "connect-answer.json" => Outcome(() => ControlMessages.ParseConnectAnswer(Headers(c)).ToJsonNode()),
        "data-request.json" => Outcome(() => ControlMessages.ParseDataRequest(c["path"]!.GetValue<string>(), Headers(c)).ToJsonNode()),
        "enroll-request.json" => Outcome(() => ControlMessages.ParseEnrollRequest(TextOf(c)).ToJsonNode()),
        "enroll-answer.json" => Outcome(() => ControlMessages.ParseEnrollAnswer(TextOf(c)).ToJsonNode()),
        "error-answer.json" => Outcome(() => ControlMessages.ParseErrorAnswer(TextOf(c)).ToJsonNode()),
        "secrets.json" => Outcome(() => JsonValue.Create(ControlSignatures.SecretHash(ControlSignatures.ParseSecret(c["kind"]!.GetValue<string>(), c["secret"]!.GetValue<string>())))),
        "signatures.json" => Signature(c),
        _ => throw new InvalidOperationException($"no runner for {file}"),
    };

    private static JsonNode Signature(JsonObject c)
    {
        var fields = c["fields"]!.AsObject().ToDictionary(p => p.Key, p => p.Value!.GetValue<string>());
        var text = Outcome(() => JsonValue.Create(ControlSignatures.SignedText(c["purpose"]!.GetValue<string>(), fields)));
        if (text["error"] is not null) return text;
        var signed = text["value"]!.GetValue<string>();
        return new JsonObject
        {
            ["text"] = signed,
            ["valid"] = ControlSignatures.Verify(c["publicKey"]!.GetValue<string>(), signed, c["signature"]!.GetValue<string>()),
        };
    }

    /// <summary>Equal as JSON values: same keys, strings by their text, numbers by their value.</summary>
    private static bool Same(JsonNode? a, JsonNode? b)
    {
        if (a is null || b is null) return a is null && b is null;
        if (a.GetValueKind() != b.GetValueKind()) return false;
        switch (a)
        {
            case JsonObject o:
                var other = b.AsObject();
                return o.Count == other.Count && o.All(p => other.ContainsKey(p.Key) && Same(p.Value, other[p.Key]));
            case JsonArray arr:
                var items = b.AsArray();
                return arr.Count == items.Count && arr.Select((v, i) => Same(v, items[i])).All(x => x);
            default:
                return a.GetValueKind() switch
                {
                    JsonValueKind.String => a.GetValue<string>() == b.GetValue<string>(),
                    JsonValueKind.Number => Number(a) == Number(b),
                    _ => true,
                };
        }
    }

    private static double Number(JsonNode n) => double.Parse(n.ToJsonString(), System.Globalization.CultureInfo.InvariantCulture);

    [Fact]
    public void The_constants_are_the_ones_constants_json_fixes()
    {
        var k = Fixture("constants.json");
        Assert.Equal(ControlProtocol.Name, k["protocol"]!.GetValue<string>());
        var headers = k["headers"]!;
        Assert.Equal(ControlProtocol.MachineHeader, headers["machine"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.ChannelHeader, headers["channel"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.PolicyHashHeader, headers["policyHash"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.RunHeader, headers["run"]!.GetValue<string>());
        var paths = k["paths"]!;
        Assert.Equal(ControlProtocol.MachinePath, paths["machine"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.ConnectPath, paths["connect"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.DataPathPrefix, paths["data"]!.GetValue<string>());
        Assert.Equal(ControlProtocol.EnrollPath, paths["enroll"]!.GetValue<string>());
        var limits = k["limits"]!.AsObject();
        var mine = new Dictionary<string, long>
        {
            ["authTimeoutMs"] = ControlProtocol.AuthTimeoutMs,
            ["maxUnauthenticatedPerAddress"] = ControlProtocol.MaxUnauthenticatedPerAddress,
            ["maxControlMessageBytes"] = ControlProtocol.MaxControlMessageBytes,
            ["maxDataMessageBytes"] = ControlProtocol.MaxDataMessageBytes,
            ["heartbeatIntervalMs"] = ControlProtocol.HeartbeatIntervalMs,
            ["offlineAfterMs"] = ControlProtocol.OfflineAfterMs,
            ["defaultWaitMs"] = ControlProtocol.DefaultWaitMs,
            ["maxWaitMs"] = ControlProtocol.MaxWaitMs,
            ["retryAfterSeconds"] = ControlProtocol.RetryAfterSeconds,
            ["maxRunHeaderChars"] = ControlProtocol.MaxRunHeaderChars,
            ["maxJsonDepth"] = ControlProtocol.MaxJsonDepth,
            ["maxBotNameChars"] = ControlProtocol.MaxBotNameChars,
            ["maxErrorMessageChars"] = ControlProtocol.MaxErrorMessageChars,
        };
        Assert.Equal(limits.Select(p => p.Key).Order(StringComparer.Ordinal), mine.Keys.Order(StringComparer.Ordinal));
        foreach (var (key, value) in mine) Assert.True(limits[key]!.GetValue<long>() == value, key);
        var prefixes = k["secretPrefixes"]!.AsObject();
        Assert.Equal(ControlProtocol.SecretPrefixes.OrderBy(p => p.Key, StringComparer.Ordinal), prefixes.Select(p => KeyValuePair.Create(p.Key, p.Value!.GetValue<string>())).OrderBy(p => p.Key, StringComparer.Ordinal));
        var errors = k["errors"]!.AsObject();
        Assert.Equal(errors.Select(p => p.Key).Order(StringComparer.Ordinal), ControlProtocol.Errors.Keys.Order(StringComparer.Ordinal));
        foreach (var (code, value) in errors)
        {
            Assert.True(value!["http"]?.GetValue<int>() == ControlProtocol.Errors[code].Http, $"{code} http");
            Assert.True(value["close"]?.GetValue<int>() == ControlProtocol.Errors[code].Close, $"{code} close");
        }
    }

    private static string Padded(int bytes)
    {
        const string head = "{\"type\":\"revoked\",\"pad\":\"";
        const string tail = "\"}";
        // "é" is two bytes in UTF-8: the limit counts bytes, not characters.
        var text = head + new string('é', (bytes - head.Length - tail.Length) / 2) + tail;
        return text + new string(' ', bytes - Encoding.UTF8.GetByteCount(text));
    }

    [Fact]
    public void A_control_message_of_exactly_1_MiB_is_read_and_one_byte_more_is_too_large()
    {
        Assert.Equal(1024 * 1024, Encoding.UTF8.GetByteCount(Padded(1024 * 1024)));
        Assert.IsType<Revoked>(ControlMessages.ParseServiceMessage(Padded(1024 * 1024)));
        var e = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseServiceMessage(Padded(1024 * 1024 + 1)));
        Assert.Equal(("too_large", "$"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseMachineMessage(Padded(1024 * 1024 + 1)));
        Assert.Equal(("too_large", "$"), (e.Code, e.Field));
    }

    [Fact]
    public void What_the_machine_sends_its_parser_reads_back()
    {
        var nonce = ControlSignatures.NewNonce();
        Assert.Matches("^[0-9a-f]{64}$", nonce);
        Assert.NotEqual(nonce, ControlSignatures.NewNonce());
        var heartbeat = new Heartbeat("0.3.0-beta.1", HeartbeatModes.Unattended, HeartbeatSessions.Active, true, "8ab10da91324e43d5eb22c2e78e3b918", new string('a', 64));
        Assert.Equal(heartbeat, ControlMessages.ParseMachineMessage(heartbeat.ToJson()));
        var idle = heartbeat with { Busy = false, Channel = null };
        Assert.Equal(idle, ControlMessages.ParseMachineMessage(idle.ToJson()));
        Assert.DoesNotContain("channel", idle.ToJson(), StringComparison.Ordinal);
        var auth = new MachineAuth("m1", new string('A', 86));
        Assert.Equal(auth, ControlMessages.ParseMachineMessage(auth.ToJson()));
        Assert.Equal(new OpenChannel("8ab10da91324e43d5eb22c2e78e3b918", nonce),
            ControlMessages.ParseServiceMessage($"{{\"type\":\"open\",\"channel\":\"8ab10da91324e43d5eb22c2e78e3b918\",\"nonce\":\"{nonce}\"}}"));
    }

    [Fact]
    public void The_builders_refuse_what_the_parsers_would_refuse()
    {
        var e = Assert.Throws<ControlProtocolException>(() => ControlMessages.HeartbeatMessage("0.3", HeartbeatModes.Unattended, HeartbeatSessions.Active, false, null, new string('a', 64)));
        Assert.Equal(("invalid_message", "version"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.AuthMessage("a.b", new string('A', 86)));
        Assert.Equal(("invalid_message", "machine"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.DataAuthorization("m1", "short"));
        Assert.Equal(("invalid_message", "signature"), (e.Code, e.Field));
    }

    [Fact]
    public void A_signature_from_a_software_P256_key_verifies_and_fails_for_any_other_text()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var publicKey = ControlSignatures.PublicKeyText(key);
        Assert.Matches("^[A-Za-z0-9_-]{122}$", publicKey);
        var text = ControlSignatures.SignedText(ControlSignatures.Machine, new Dictionary<string, string> { ["machine"] = "m1", ["nonce"] = ControlSignatures.NewNonce() });
        var signature = ControlSignatures.Sign(key, text);
        Assert.Matches("^[A-Za-z0-9_-]{86}$", signature);
        Assert.True(ControlSignatures.Verify(publicKey, text, signature));
        Assert.False(ControlSignatures.Verify(publicKey, text + "x", signature));
        Assert.False(ControlSignatures.Verify("not a key", text, signature));
        Assert.False(ControlSignatures.Verify(publicKey, text, "not a signature"));
        Assert.Equal($"RPA-Signature m1 {signature}", ControlMessages.DataAuthorization("m1", signature));

        var enroll = new EnrollRequest("rpa_et_" + new string('A', 43), "BOT-1", publicKey, signature, null);
        Assert.Equal(enroll, ControlMessages.ParseEnrollRequest(enroll.ToJson()));
    }

    [Fact]
    public void A_key_on_another_curve_is_not_a_public_key_of_the_protocol()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        var e = Assert.Throws<ControlProtocolException>(() => ControlSignatures.PublicKeyText(key));
        Assert.Equal(("invalid_message", "publicKey"), (e.Code, e.Field));
    }
}
