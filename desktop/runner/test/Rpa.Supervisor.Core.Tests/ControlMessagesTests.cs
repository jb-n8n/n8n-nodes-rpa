using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The rpa-control/1 contract in C#: every fixture in images/control/protocol/fixtures (read from the source
/// tree, so a fixture removed there is gone here too) gives what it says, as it does in RPA Control (Node) and the
/// engine (TypeScript).</summary>
public sealed class ControlMessagesTests
{
    private static readonly string FixtureDir = FindFixtures();

    /// <summary>The fixtures folder of the checkout the tests were built from: up from the test output.</summary>
    private static string FindFixtures()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "images", "control", "protocol", "fixtures");
            if (File.Exists(Path.Combine(candidate, "constants.json"))) return candidate;
        }
        throw new DirectoryNotFoundException("images/control/protocol/fixtures was not found above the test output");
    }

    private static JsonObject Fixture(string name) => JsonNode.Parse(File.ReadAllText(Path.Combine(FixtureDir, name)))!.AsObject();

    private static readonly string[] Files =
    [
        "audience.json", "connect-request.json", "not-leader-again.json", "data-request.json", "enroll-answer.json", "enroll-request.json", "error-answer.json",
        "from-machine.json", "from-service.json", "reconnect.json", "run-metadata.json", "secrets.json", "signatures.json",
        "worker-message.json",
    ];

    /// <summary>The work queues belong to the service and the workers (constants.json machineSide.without): the machine
    /// side has no parser for these.</summary>
    private static readonly string[] NotOnTheMachineSide = ["queue-claim-answer.json", "queue-claim.json", "queue-path.json"];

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
    public void Every_fixture_file_is_run_or_named_as_not_on_the_machine_side()
    {
        var present = Directory.GetFiles(FixtureDir, "*.json").Select(f => Path.GetFileName(f)).Where(f => f != "constants.json").Order(StringComparer.Ordinal);
        Assert.Equal(Files.Concat(NotOnTheMachineSide).Order(StringComparer.Ordinal), present);
        var without = Fixture("constants.json")["machineSide"]!["without"]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
        Assert.Contains("queueNext", without);
        Assert.Contains("paths.queues", without);
        foreach (var file in Files) Assert.NotEmpty(Fixture(file)["cases"]!.AsArray());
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

    private static string? StringOrNull(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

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
        "from-machine.json" => Outcome(() => ControlMessages.ParseMachineMessage(TextOf(c), c["authenticated"]!.GetValue<bool>()).ToJsonNode()),
        "run-metadata.json" => Outcome(() => ControlMessages.ParseRunMetadata(TextOf(c)).ToJsonNode()),
        // The client key is not in ToJson; the fixtures name it as a field.
        "connect-request.json" => Outcome(() =>
        {
            var r = ControlMessages.ParseConnectRequest(c["query"]!.GetValue<string>(), Headers(c));
            var o = r.ToJsonNode();
            o["clientKey"] = r.ClientKey;
            return o;
        }),
        "worker-message.json" => Outcome(() => ControlMessages.ParseWorkerMessage(TextOf(c)).ToJsonNode()),
        "data-request.json" => Outcome(() => ControlMessages.ParseDataRequest(c["path"]!.GetValue<string>(), Headers(c)).ToJsonNode()),
        // The token is not in ToJson; the fixtures leave it out, and a test below checks it.
        "enroll-request.json" => Outcome(() => ControlMessages.ParseEnrollRequest(TextOf(c)).ToJsonNode()),
        "audience.json" => Outcome(() => JsonValue.Create(ControlSignatures.AudienceOf(c["url"]!.GetValue<string>()))),
        "enroll-answer.json" => Outcome(() => ControlMessages.ParseEnrollAnswer(TextOf(c)).ToJsonNode()),
        "error-answer.json" => Outcome(() => ControlMessages.ParseErrorAnswer(TextOf(c)).ToJsonNode()),
        "secrets.json" => Outcome(() => JsonValue.Create(ControlSignatures.SecretHash(ControlSignatures.ParseSecret(c["kind"]!.GetValue<string>(), StringOrNull(c["secret"]))))),
        "signatures.json" => Signature(c),
        "reconnect.json" => Outcome(() => Reconnect(c)),
        "not-leader-again.json" => Outcome(() =>
        {
            var input = c["input"]!.AsObject();
            // code absent: the client could not read the body; null: the body has no error code.
            var bodyRead = input.ContainsKey("code");
            return JsonValue.Create(ControlReconnect.NotLeaderAgainMs(input["status"]!.GetValue<int>(), input["elapsedMs"]!.GetValue<long>(),
                input["limitMs"]!.GetValue<long>(), input["random"]!.GetValue<double>(), bodyRead, input["code"]?.GetValue<string>()))!;
        }),
        _ => throw new InvalidOperationException($"no runner for {file}"),
    };

    private static JsonNode Signature(JsonObject c)
    {
        // A field that is not a string is left out: the check then names it, as it does for a field that is missing.
        var fields = c["fields"] is JsonObject o
            ? o.Where(p => StringOrNull(p.Value) is not null).ToDictionary(p => p.Key, p => StringOrNull(p.Value)!)
            : null;
        var text = Outcome(() => JsonValue.Create(ControlSignatures.SignedText(c["purpose"]!.GetValue<string>(), fields)));
        if (text["error"] is not null) return text;
        var signed = text["value"]!.GetValue<string>();
        return new JsonObject
        {
            ["text"] = signed,
            ["valid"] = ControlSignatures.Verify(StringOrNull(c["publicKey"]), signed, StringOrNull(c["signature"])),
        };
    }

    private static JsonNode Reconnect(JsonObject c)
    {
        var input = c["input"]!.AsObject();
        int? Int(string name) => input[name]?.GetValue<int>();
        if (c["op"]!.GetValue<string>() == "retryAfter")
        {
            // A list that is not one of strings is passed as null, which RetryAfterSeconds refuses as the fixture says.
            var values = input["values"] is JsonArray list && list.All(v => StringOrNull(v) is not null)
                ? list.Select(v => StringOrNull(v)!).ToList() : null;
            return JsonValue.Create(ControlReconnect.RetryAfterSeconds(values))!;
        }
        if (c["op"]!.GetValue<string>() == "leaderDelay")
        {
            var after = input["retryAfterSeconds"]?.GetValue<long>();
            return JsonValue.Create(ControlReconnect.LeaderBackoffMs(Int("attempt") ?? 0, input["random"]!.GetValue<double>(), after));
        }
        if (c["op"]!.GetValue<string>() == "delay")
        {
            // A Retry-After that is not a whole number of seconds is ignored where the header is read: it never reaches
            // DelayMs, which takes whole seconds.
            var ras = input["retryAfterSeconds"]?.GetValue<double>();
            long? retryAfter = ras is { } r && r == Math.Floor(r) && Math.Abs(r) < 1e15 ? (long)r : null;
            return JsonValue.Create(ControlReconnect.DelayMs(input["action"]!.GetValue<string>(), Int("attempt") ?? 0, input["random"]!.GetValue<double>(), retryAfter));
        }
        return JsonValue.Create(ControlReconnect.Action(input["side"]!.GetValue<string>(), StringOrNull(input["code"]), Int("status"), Int("closeCode"),
            input["ready"]?.GetValue<bool>() ?? false, input["authSent"]?.GetValue<bool>() ?? false));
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

    private static JsonArray Strings(IEnumerable<string> list) => new(list.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray());

    /// <summary>Every constant of the machine side, written as constants.json writes it.</summary>
    private static JsonObject MachineSideConstants()
    {
        var errors = new JsonObject();
        foreach (var (code, e) in ControlProtocol.Errors)
            errors[code] = new JsonObject { ["http"] = e.Http, ["close"] = e.Close, ["sender"] = e.Sender, ["machine"] = e.Machine, ["worker"] = e.Worker };
        return new JsonObject
        {
            ["protocol"] = ControlProtocol.Name,
            ["headers"] = new JsonObject { ["policyHash"] = ControlProtocol.PolicyHashHeader, ["run"] = ControlProtocol.RunHeader },
            ["paths"] = new JsonObject
            {
                ["machine"] = ControlProtocol.MachinePath, ["connect"] = ControlProtocol.ConnectPath,
                ["data"] = ControlProtocol.DataPathPrefix, ["enroll"] = ControlProtocol.EnrollPath,
            },
            ["secretPrefixes"] = new JsonObject(ControlProtocol.SecretPrefixes.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)p.Value))),
            ["bytes"] = new JsonObject
            {
                ["nonce"] = ControlProtocol.NonceBytes, ["channel"] = ControlProtocol.ChannelBytes, ["signature"] = ControlProtocol.SignatureBytes,
                ["publicKey"] = ControlProtocol.PublicKeyBytes, ["secret"] = ControlProtocol.SecretBytes,
            },
            ["limits"] = new JsonObject
            {
                ["authTimeoutMs"] = ControlProtocol.AuthTimeoutMs,
                ["welcomeTimeoutMs"] = ControlProtocol.WelcomeTimeoutMs,
                ["openTimeoutMs"] = ControlProtocol.OpenTimeoutMs,
                ["notLeaderRetryMs"] = ControlProtocol.NotLeaderRetryMs,
                ["leaderSearchMs"] = ControlProtocol.LeaderSearchMs,
                ["maxChannelAttemptsPerMinute"] = ControlProtocol.MaxChannelAttemptsPerMinute,
                ["rememberedChannelIds"] = ControlProtocol.RememberedChannelIds,
                ["maxUnauthenticatedPerAddress"] = ControlProtocol.MaxUnauthenticatedPerAddress,
                ["maxUnauthenticatedTotal"] = ControlProtocol.MaxUnauthenticatedTotal,
                ["ipv6PrefixBits"] = ControlProtocol.Ipv6PrefixBits,
                ["maxPreAuthMessageBytes"] = ControlProtocol.MaxPreAuthMessageBytes,
                ["maxControlMessageBytes"] = ControlProtocol.MaxControlMessageBytes,
                ["maxDataMessageBytes"] = ControlProtocol.MaxDataMessageBytes,
                ["heartbeatIntervalMs"] = ControlProtocol.HeartbeatIntervalMs,
                ["minHeartbeatGapMs"] = ControlProtocol.MinHeartbeatGapMs,
                ["offlineAfterMs"] = ControlProtocol.OfflineAfterMs,
                ["pingIntervalMs"] = ControlProtocol.PingIntervalMs,
                ["silenceTimeoutMs"] = ControlProtocol.SilenceTimeoutMs,
                ["connectTimeoutMs"] = ControlProtocol.ConnectTimeoutMs,
                ["closeHandshakeTimeoutMs"] = ControlProtocol.CloseHandshakeTimeoutMs,
                ["duplicateProbeMs"] = ControlProtocol.DuplicateProbeMs,
                ["maxMachineMessages"] = ControlProtocol.MaxMachineMessages,
                ["machineMessageWindowMs"] = ControlProtocol.MachineMessageWindowMs,
                ["defaultWaitMs"] = ControlProtocol.DefaultWaitMs,
                ["maxWaitMs"] = ControlProtocol.MaxWaitMs,
                ["retryAfterSeconds"] = ControlProtocol.RetryAfterSeconds,
                ["maxRetryAfterSeconds"] = ControlProtocol.MaxRetryAfterSeconds,
                ["backoffInitialMs"] = ControlProtocol.BackoffInitialMs,
                ["backoffMaxMs"] = ControlProtocol.BackoffMaxMs,
                ["pendingRetryMs"] = ControlProtocol.PendingRetryMs,
                ["parkedRetryMs"] = ControlProtocol.ParkedRetryMs,
                ["retryJitterPercent"] = ControlProtocol.RetryJitterPercent,
                ["stableAfterMs"] = ControlProtocol.StableAfterMs,
                ["maxStartDelayMs"] = ControlProtocol.MaxStartDelayMs,
                ["maxRunHeaderChars"] = ControlProtocol.MaxRunHeaderChars,
                ["maxJsonDepth"] = ControlProtocol.MaxJsonDepth,
                ["maxBotNameChars"] = ControlProtocol.MaxBotNameChars,
                ["maxErrorMessageChars"] = ControlProtocol.MaxErrorMessageChars,
                ["maxRefusalBodyBytes"] = ControlProtocol.MaxRefusalBodyBytes,
                ["maxRunVersion"] = ControlProtocol.MaxRunVersion,
                ["maxFeatures"] = ControlProtocol.MaxFeatures,
                ["maxFragments"] = ControlProtocol.MaxFragments,
                ["minFragmentBytes"] = ControlProtocol.MinFragmentBytes,
                ["enrollmentTokenMaxUses"] = ControlProtocol.EnrollmentTokenMaxUses,
                ["enrollmentTokenMaxHours"] = ControlProtocol.EnrollmentTokenMaxHours,
            },
            ["formats"] = new JsonObject(ControlFormats.Patterns.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)p.Value))),
            ["botNameRefused"] = new JsonArray(ControlProtocol.BotNameRefused.Select(r => (JsonNode?)new JsonArray(r.From, r.To)).ToArray()),
            ["enums"] = new JsonObject(ControlProtocol.Enums.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)Strings(p.Value)))),
            ["purposes"] = new JsonObject(ControlSignatures.Purposes.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)Strings(p.Value)))),
            ["errors"] = errors,
            ["machineCloses"] = new JsonObject
            {
                ["silence"] = MachineCloses.Silence, ["welcomeTimeout"] = MachineCloses.WelcomeTimeout, ["shutdown"] = MachineCloses.Shutdown,
                ["signingFailed"] = MachineCloses.SigningFailed, ["afterRevoked"] = MachineCloses.AfterRevoked,
            },
        };
    }

    [Fact]
    public void The_constants_are_every_one_constants_json_fixes_for_the_machine_side()
    {
        var k = Fixture("constants.json");
        var without = k["machineSide"]!["without"]!.AsArray().Select(n => n!.GetValue<string>()).ToHashSet(StringComparer.Ordinal);
        // constants.json as the machine side should hold it: without the description, machineSide, what belongs to the
        // service and the workers, and with each format as its pattern (its samples are checked below).
        var expected = new JsonObject();
        foreach (var (key, value) in k)
        {
            if (key is "description" or "machineSide" || without.Contains(key)) continue;
            var copy = value!.DeepClone();
            if (copy is JsonObject o)
                foreach (var name in o.Select(p => p.Key).ToList())
                    if (without.Contains($"{key}.{name}")) o.Remove(name);
            if (key == "formats")
                foreach (var name in copy.AsObject().Select(p => p.Key).ToList())
                    copy[name] = copy[name]!["pattern"]!.GetValue<string>();
            expected[key] = copy;
        }
        var mine = MachineSideConstants();
        Assert.Equal(expected.Select(p => p.Key).Order(StringComparer.Ordinal), mine.Select(p => p.Key).Order(StringComparer.Ordinal));
        foreach (var (key, value) in expected)
            Assert.True(Same(value, mine[key]), $"{key}: constants.json {value!.ToJsonString()}, mine {mine[key]!.ToJsonString()}");
        foreach (var name in without) Assert.True(name.Contains('.', StringComparison.Ordinal) || k.ContainsKey(name), name);
    }

    [Fact]
    public void Every_format_has_samples_both_ways_and_every_limit_section_whole_positive_numbers()
    {
        var k = Fixture("constants.json");
        foreach (var (name, f) in k["formats"]!.AsObject())
        {
            Assert.True(f!["accept"]!.AsArray().Count > 0, $"{name} has accept samples");
            Assert.True(f["refuse"]!.AsArray().Count > 0, $"{name} has refuse samples");
        }
        // Also the sections the machine side does not use (queueNext, queueLimits, auditLimits): none may be emptied.
        foreach (var section in new[] { "limits", "queueNext", "queueLimits", "auditLimits", "bytes", "machineCloses" })
            foreach (var (name, v) in k[section]!.AsObject())
                Assert.True(v is JsonValue n && n.GetValueKind() == JsonValueKind.Number && n.GetValue<double>() is var d && d > 0 && d == Math.Floor(d), $"{section}.{name}");
    }

    [Fact]
    public void Every_format_accepts_and_refuses_its_samples()
    {
        var formats = Fixture("constants.json")["formats"]!.AsObject();
        foreach (var name in ControlFormats.Patterns.Keys)
        {
            foreach (var v in formats[name]!["accept"]!.AsArray()) Assert.True(ControlFormats.Matches(name, v!.GetValue<string>()), $"{name} accepts {v.ToJsonString()}");
            foreach (var v in formats[name]!["refuse"]!.AsArray()) Assert.False(ControlFormats.Matches(name, v!.GetValue<string>()), $"{name} refuses {v.ToJsonString()}");
        }
    }

    [Fact]
    public void The_close_codes_are_unique_and_each_closes_with_its_code_as_reason()
    {
        var closes = ControlProtocol.Errors.Where(e => e.Value.Close is not null).Select(e => e.Value.Close).ToList();
        Assert.Equal(closes.Count, closes.Distinct().Count());
        Assert.Equal((4503, "no_free_machine"), ControlMessages.CloseFor(ControlErrors.NoFreeMachine));
        Assert.Equal((4423, "runner_busy"), ControlMessages.CloseFor(ControlErrors.RunnerBusy));
        var e = Assert.Throws<ControlProtocolException>(() => ControlMessages.CloseFor(ControlErrors.NameTaken));
        Assert.Equal(("invalid_message", "code"), (e.Code, e.Field));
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
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseMachineMessage(Padded(1024 * 1024 + 1), authenticated: true));
        Assert.Equal(("too_large", "$"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseMachineMessage(Padded(4097)));
        Assert.Equal(("too_large", "$"), (e.Code, e.Field));
    }

    [Fact]
    public void What_the_machine_sends_its_parser_reads_back()
    {
        var nonce = ControlSignatures.NewNonce();
        Assert.Matches("^[0-9a-f]{64}$", nonce);
        Assert.NotEqual(nonce, ControlSignatures.NewNonce());
        var heartbeat = ControlMessages.HeartbeatMessage("0.3.0-beta.1", HeartbeatModes.Unattended, HeartbeatSessions.Active, true, "8ab10da91324e43d5eb22c2e78e3b918", new string('a', 64), ["later-thing"]);
        Assert.Equal(heartbeat, ControlMessages.ParseMachineMessage(heartbeat, authenticated: true).ToJson());
        var idle = ControlMessages.HeartbeatMessage("0.3.0", HeartbeatModes.Unattended, HeartbeatSessions.Active, false, null, new string('a', 64));
        Assert.DoesNotContain("channel", idle, StringComparison.Ordinal);
        Assert.DoesNotContain("features", idle, StringComparison.Ordinal);
        var auth = ControlMessages.AuthMessage("m1", new string('A', 86));
        Assert.Equal(new MachineAuth("m1", new string('A', 86)), ControlMessages.ParseMachineMessage(auth));
        var wrongPlace = Assert.Throws<ControlProtocolException>(() => ControlMessages.ParseMachineMessage(auth, authenticated: true));
        Assert.Equal(("invalid_message", "type"), (wrongPlace.Code, wrongPlace.Field));
        Assert.Equal(new OpenChannel("8ab10da91324e43d5eb22c2e78e3b918", nonce),
            ControlMessages.ParseServiceMessage($"{{\"type\":\"open\",\"channel\":\"8ab10da91324e43d5eb22c2e78e3b918\",\"nonce\":\"{nonce}\"}}"));
    }

    [Fact]
    public void The_builders_refuse_what_the_parsers_would_refuse()
    {
        var e = Assert.Throws<ControlProtocolException>(() => ControlMessages.HeartbeatMessage("0.3", HeartbeatModes.Unattended, HeartbeatSessions.Active, false, null, new string('a', 64)));
        Assert.Equal(("invalid_message", "version"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.HeartbeatMessage("0.3.0", "not a mode", HeartbeatSessions.Active, false, null, new string('a', 64)));
        Assert.Equal(("invalid_message", "mode"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.AuthMessage("a.b", new string('A', 86)));
        Assert.Equal(("invalid_message", "machineId"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.DataAuthorization("m1", "short"));
        Assert.Equal(("invalid_message", "signature"), (e.Code, e.Field));
        // A lone surrogate cannot be written as JSON: the protocol's own error, as the parsers say of such a text.
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.HeartbeatMessage("0.3.0", HeartbeatModes.Unattended, HeartbeatSessions.Active, false, null, new string('a', 64), ["\ud800"]));
        Assert.Equal(("invalid_message", "$"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.AuthMessage("m\udc00", new string('A', 86)));
        Assert.Equal(("invalid_message", "$"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlMessages.EnrollBody("token", "n\ud800", "key", "proof"));
        Assert.Equal(("invalid_message", "$"), (e.Code, e.Field));
    }

    [Fact]
    public void A_signature_from_a_software_P256_key_verifies_and_fails_for_any_other_text()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var publicKey = ControlSignatures.PublicKeyText(key);
        Assert.Matches("^[A-Za-z0-9_-]{122}$", publicKey);
        var audience = ControlSignatures.AudienceOf(new Uri("wss://RPA.Example.com/v1/machine"));
        Assert.Equal("rpa.example.com:443", audience);
        Assert.Equal("rpa.example.com:8443", ControlSignatures.AudienceOf(new Uri("https://rpa.example.com:8443")));
        var refused = Assert.Throws<ControlProtocolException>(() => ControlSignatures.AudienceOf("https://[2001:db8::1]/"));
        Assert.Equal(("invalid_message", "audience"), (refused.Code, refused.Field));
        Assert.Contains("host name", refused.Message, StringComparison.Ordinal);
        var nonce = ControlSignatures.NewNonce();
        var text = ControlSignatures.MachineText(audience, "m1", nonce);
        Assert.Equal($"rpa-control/1\nmachine\nrpa.example.com:443\nm1\n{nonce}", text);
        var signature = ControlSignatures.Sign(key, text);
        Assert.Matches("^[A-Za-z0-9_-]{86}$", signature);
        Assert.True(ControlSignatures.Verify(publicKey, text, signature));
        Assert.False(ControlSignatures.Verify(publicKey, text + "x", signature));
        Assert.False(ControlSignatures.Verify(publicKey, ControlSignatures.MachineText("other.example.com:443", "m1", nonce), signature));
        Assert.False(ControlSignatures.Verify("not a key", text, signature));
        Assert.False(ControlSignatures.Verify(publicKey, text, "not a signature"));
        Assert.False(ControlSignatures.Verify(null, text, signature));
        Assert.Equal($"RPA-Signature m1 {signature}", ControlMessages.DataAuthorization("m1", signature));
        Assert.Matches("^[0-9a-f]{64}$", ControlSignatures.KeyFingerprint(publicKey));
    }

    [Fact]
    public void A_key_on_another_curve_is_not_a_public_key_of_the_protocol()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        var e = Assert.Throws<ControlProtocolException>(() => ControlSignatures.PublicKeyText(key));
        Assert.Equal(("invalid_message", "publicKey"), (e.Code, e.Field));
    }

    [Fact]
    public void The_enrollment_token_and_the_client_key_stay_out_of_ToString_ToJson_a_serializer_and_the_debugger()
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var token = "rpa_et_" + new string('E', 42) + "A";
        var body = ControlMessages.EnrollBody(token, "BOT-1", ControlSignatures.PublicKeyText(key), new string('A', 86));
        Assert.Contains(token, body, StringComparison.Ordinal);
        var enroll = ControlMessages.ParseEnrollRequest(body);
        Assert.Equal(token, enroll.Token);
        Assert.Equal(new EnrollRequest(token, "BOT-1", ControlSignatures.PublicKeyText(key), new string('A', 86), null), enroll);
        Assert.DoesNotContain(token, enroll.ToJson(), StringComparison.Ordinal);
        Assert.DoesNotContain(token, enroll.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(token, JsonSerializer.Serialize(enroll), StringComparison.Ordinal);
        Assert.Contains("BOT-1", enroll.ToString(), StringComparison.Ordinal);
        foreach (var (type, name) in new[] { (typeof(EnrollRequest), nameof(EnrollRequest.Token)), (typeof(ConnectRequest), nameof(ConnectRequest.ClientKey)) })
        {
            var property = type.GetProperty(name)!;
            Assert.Equal(DebuggerBrowsableState.Never, property.GetCustomAttribute<DebuggerBrowsableAttribute>()?.State);
            Assert.NotNull(property.GetCustomAttribute<System.Text.Json.Serialization.JsonIgnoreAttribute>());
        }
        // Each case of the shared fixture: the token is read, and only by name.
        foreach (var c in Fixture("enroll-request.json")["cases"]!.AsArray().Select(n => n!.AsObject()).Where(n => n["expect"]!["value"] is not null))
        {
            var given = c["message"]!["token"]!.GetValue<string>();
            var parsed = ControlMessages.ParseEnrollRequest(TextOf(c));
            Assert.Equal(given, parsed.Token);
            Assert.DoesNotContain(given, parsed.ToJson(), StringComparison.Ordinal);
            Assert.DoesNotContain(given, parsed.ToString(), StringComparison.Ordinal);
        }

        var clientKey = "rpa_ck_" + new string('C', 42) + "A";
        var run = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{{\"workflowId\":\"w1\",\"executionId\":\"7\",\"mode\":\"run\",\"hash\":\"{new string('b', 64)}\"}}"))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var request = ControlMessages.ParseConnectRequest("pool=finance", new Dictionary<string, string> { ["Authorization"] = $"Bearer {clientKey}", ["X-RPA-Run"] = run });
        Assert.Equal(clientKey, request.ClientKey);
        Assert.DoesNotContain(clientKey, request.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(clientKey, request.ToJson(), StringComparison.Ordinal);
        Assert.DoesNotContain(clientKey, JsonSerializer.Serialize(request), StringComparison.Ordinal);
        Assert.Contains("finance", request.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Names_compare_without_ASCII_case_only()
    {
        Assert.Equal(ControlMessages.NameKey("BOTPC-01"), ControlMessages.NameKey("botpc-01"));
        Assert.NotEqual("k", ControlMessages.NameKey("K"));
    }

    [Fact]
    public void Reconnecting_backs_off_with_jitter_and_honours_one_Retry_After()
    {
        // Nothing stops a machine: revoked after its auth parks it; a worker still stops.
        Assert.Equal(ControlReconnect.Parked, ControlReconnect.Action("machine", ControlErrors.MachineRevoked, closeCode: 4410, authSent: true));
        Assert.Equal(ControlReconnect.Stop, ControlReconnect.Action("worker", ControlErrors.MachineRevoked, closeCode: 4410));
        Assert.Equal(ControlReconnect.Pending, ControlReconnect.Action("machine", ControlErrors.MachineRevoked, closeCode: 4410));
        Assert.Equal(ControlReconnect.Pending, ControlReconnect.Action("machine", ControlErrors.MachineRevoked, status: 410, authSent: true));
        Assert.Equal(ControlReconnect.Pending, ControlReconnect.Action("machine", status: 404));
        Assert.Equal(ControlReconnect.Retry, ControlReconnect.Action("machine", closeCode: 4408));
        Assert.Equal(ControlReconnect.Pending, ControlReconnect.Action("machine", ControlErrors.MachinePending, closeCode: 4403));
        Assert.Equal(ControlReconnect.Retry, ControlReconnect.Action("machine", closeCode: 1006));
        Assert.Equal(45_000, ControlReconnect.DelayMs(ControlReconnect.Retry, 1000, 0.75));
        Assert.Equal(2000, ControlReconnect.DelayMs(ControlReconnect.Retry, 0, 0, retryAfterSeconds: 2));
        Assert.Equal(4_500_000, ControlReconnect.DelayMs(ControlReconnect.Retry, 0, 0.5, retryAfterSeconds: 99_999_999_999));
        Assert.Equal(60_000, ControlReconnect.DelayMs(ControlReconnect.Pending, 0, 0));
        Assert.Equal(89_999, ControlReconnect.DelayMs(ControlReconnect.Pending, 0, Math.BitDecrement(1.0)));
        Assert.Equal(3_600_000, ControlReconnect.DelayMs(ControlReconnect.Parked, 0, 0));
        Assert.Equal(5_399_999, ControlReconnect.DelayMs(ControlReconnect.Parked, 0, Math.BitDecrement(1.0)));
        // Task.Delay takes at most int.MaxValue milliseconds: the ceiling keeps every delay under it.
        Assert.True(ControlReconnect.DelayMs(ControlReconnect.Pending, 0, Math.BitDecrement(1.0), retryAfterSeconds: long.MaxValue) <= int.MaxValue);
        Assert.Equal(7L, ControlReconnect.RetryAfterSeconds(["7"]));
        Assert.Null(ControlReconnect.RetryAfterSeconds(["7", "9"]));
        // char.IsDigit would take an Arabic-Indic three; the protocol takes 0 to 9 only.
        Assert.Null(ControlReconnect.RetryAfterSeconds([new string((char)0x0663, 1)]));
        var e = Assert.Throws<ControlProtocolException>(() => ControlReconnect.DelayMs(ControlReconnect.Retry, 0, 1));
        Assert.Equal(("invalid_message", "random"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlReconnect.Action("browser"));
        Assert.Equal(("invalid_message", "side"), (e.Code, e.Field));
        e = Assert.Throws<ControlProtocolException>(() => ControlReconnect.RetryAfterSeconds(null));
        Assert.Equal(("invalid_message", "values"), (e.Code, e.Field));
    }
}
