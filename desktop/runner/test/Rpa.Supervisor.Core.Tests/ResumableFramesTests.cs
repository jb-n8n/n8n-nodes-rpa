using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The resumable data channel in C#: every case in images/control/protocol/fixtures/resume (read from the
/// source tree) gives what it says, as it does in the engine (TypeScript, resumable.test.ts), and the window delivers
/// every frame exactly once over random drop points.</summary>
public sealed class ResumableFramesTests
{
    private const string S1 = "rpa_ch_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
    private static readonly string FixtureDir = FindFixtures();

    private static string FindFixtures()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "images", "control", "protocol", "fixtures", "resume");
            if (File.Exists(Path.Combine(candidate, "constants.json"))) return candidate;
        }
        throw new DirectoryNotFoundException("images/control/protocol/fixtures/resume was not found above the test output");
    }

    private static JsonObject Fixture(string name) => JsonNode.Parse(File.ReadAllText(Path.Combine(FixtureDir, name)))!.AsObject();

    private static readonly string[] Files = ["frames.json", "offer.json", "window.json"];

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
        Assert.Equal(Files, present);
        foreach (var file in Files) Assert.NotEmpty(Fixture(file)["cases"]!.AsArray());
    }

    [Fact]
    public void The_constants_are_the_ones_constants_json_fixes()
    {
        var k = Fixture("constants.json");
        var mine = new JsonObject
        {
            ["feature"] = ResumableFrames.Feature,
            ["headers"] = new JsonObject { ["features"] = ResumableFrames.FeaturesHeader },
            ["query"] = new JsonObject { ["resume"] = ResumableFrames.ResumeQuery },
            ["fields"] = new JsonObject { ["channelFeatures"] = ResumableFrames.ChannelFeaturesField, ["channelSecret"] = ResumableFrames.ChannelSecretField },
            ["secretKind"] = ResumableFrames.SecretKind,
            ["frameKinds"] = new JsonObject(ResumableFrames.FrameKinds.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)JsonValue.Create(p.Value)))),
            ["frameBytes"] = new JsonObject(ResumableFrames.FrameBytes.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)JsonValue.Create(p.Value)))),
            ["dataFlags"] = new JsonObject { ["text"] = (int)ResumableFrames.TextFlag },
            ["limits"] = new JsonObject
            {
                ["maxFrameBytes"] = ResumableFrames.MaxFrameBytes,
                ["maxSeq"] = ResumableFrames.MaxSeq,
                ["maxUnackedBytesPerChannel"] = ResumableFrames.MaxUnackedBytesPerChannel,
                ["engineBudgetBytes"] = ResumableFrames.EngineBudgetBytes,
                ["ackAfterBytes"] = ResumableFrames.AckAfterBytes,
                ["ackDelayMs"] = ResumableFrames.AckDelayMs,
                ["defaultResumeWindowMs"] = ResumableFrames.DefaultResumeWindowMs,
                ["maxResumeWindowMs"] = ResumableFrames.MaxResumeWindowMs,
                ["resumeBackoffInitialMs"] = ResumableFrames.ResumeBackoffInitialMs,
                ["resumeBackoffMaxMs"] = ResumableFrames.ResumeBackoffMaxMs,
            },
            ["errors"] = new JsonObject(ResumableFrames.Errors.Select(p => KeyValuePair.Create(p.Key, (JsonNode?)new JsonObject
            {
                ["http"] = p.Value.Http, ["close"] = p.Value.Close, ["frame"] = p.Value.Frame, ["sender"] = p.Value.Sender, ["worker"] = p.Value.Worker,
            }))),
        };
        foreach (var (key, value) in k)
        {
            if (key == "description") continue;
            Assert.Contains(key, mine.Select(p => p.Key));
            Assert.True(Same(value, mine[key]), $"{key}: constants.json {value!.ToJsonString()}, mine {mine[key]!.ToJsonString()}");
        }
        Assert.Equal(k.Count - 1, mine.Count);
    }

    [Fact]
    public void The_constants_agree_with_rpa_control_1()
    {
        Assert.Equal(ControlProtocol.MaxDataMessageBytes, ResumableFrames.MaxFrameBytes);
        Assert.Matches(ControlFormats.Patterns["feature"], ResumableFrames.Feature);
        Assert.True(ControlProtocol.SecretPrefixes.ContainsKey(ResumableFrames.SecretKind));
        foreach (var (code, e) in ResumableFrames.Errors)
        {
            Assert.DoesNotContain(code, ControlProtocol.Errors.Keys);
            if (e.Close is { } close) Assert.DoesNotContain((int?)close, ControlProtocol.Errors.Values.Select(v => v.Close));
        }
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void Every_fixture_gives_what_it_says(string file, int index, string name)
    {
        var c = Fixture(file)["cases"]!.AsArray()[index]!.AsObject();
        switch (file)
        {
            case "frames.json":
                Frame(c, name);
                break;
            case "offer.json":
                Check(name, c["expect"], Outcome(() => OfferJson(ResumableFrames.ParseChannelOffer(c["message"]!.AsObject(), c["resume"]!.GetValue<bool>()))));
                break;
            case "window.json":
                WindowCase(c, name);
                break;
            default:
                throw new InvalidOperationException($"no runner for {file}");
        }
    }

    private static void Check(string name, JsonNode? expected, JsonNode actual) =>
        Assert.True(Same(expected, actual), $"\"{name}\": expected {expected?.ToJsonString()}, got {actual.ToJsonString()}");

    private static JsonNode Outcome(Func<JsonNode?> run)
    {
        try
        {
            return new JsonObject { ["value"] = run() };
        }
        catch (ResumableChannelException e)
        {
            return new JsonObject { ["error"] = new JsonObject { ["code"] = e.Code, ["field"] = e.Field } };
        }
    }

    // ---- frames

    private static byte[] BytesOf(JsonObject c)
    {
        var head = Convert.FromHexString(c["hex"]!.GetValue<string>());
        if (c["pad"] is not JsonObject pad) return head;
        var all = new byte[head.Length + pad["count"]!.GetValue<int>()];
        head.CopyTo(all, 0);
        all.AsSpan(head.Length).Fill(Convert.FromHexString(pad["byte"]!.GetValue<string>())[0]);
        return all;
    }

    private static void Frame(JsonObject c, string name)
    {
        if (c["op"]!.GetValue<string>() == "encode")
        {
            Check(name, c["expect"], Outcome(() => Convert.ToHexString(Encode(c["frame"]!.AsObject(), c["pad"] as JsonObject)).ToLowerInvariant()));
            return;
        }
        var bytes = BytesOf(c);
        var padded = c["pad"] is not null;
        Check(name, c["expect"], Outcome(() => FrameJson(ResumableFrames.Decode(bytes), padded)));
        if (c["expect"]!["value"] is null) return;
        // A frame that reads also writes back to the same bytes.
        Assert.Equal(bytes, ResumableFrames.Encode(ResumableFrames.Decode(bytes)));
        if (!padded) Assert.Equal(bytes, Encode(c["expect"]!["value"]!.AsObject(), null));
    }

    private static long Long(JsonNode? n) => n!.GetValue<long>();

    /// <summary>A frame to write, from the fixtures' form, through the encoder for its kind.</summary>
    private static byte[] Encode(JsonObject f, JsonObject? pad)
    {
        switch (f["kind"]!.GetValue<string>())
        {
            case "data":
                if (pad is not null)
                {
                    var payload = new byte[pad["count"]!.GetValue<int>()];
                    payload.AsSpan().Fill(Convert.FromHexString(pad["byte"]!.GetValue<string>())[0]);
                    return ResumableFrames.EncodeData(Long(f["seq"]), Long(f["ack"]), payload, pad["text"]?.GetValue<bool>() ?? false);
                }
                if (f["textUnits"] is JsonArray units) return ResumableFrames.EncodeData(Long(f["seq"]), Long(f["ack"]), new string(units.Select(u => (char)u!.GetValue<int>()).ToArray()));
                if (f["text"] is JsonNode text) return ResumableFrames.EncodeData(Long(f["seq"]), Long(f["ack"]), text.GetValue<string>());
                return ResumableFrames.EncodeData(Long(f["seq"]), Long(f["ack"]), Convert.FromHexString(f["binary"]!.GetValue<string>()), text: false);
            case "ack": return ResumableFrames.EncodeAck(Long(f["ack"]));
            case "resume": return ResumableFrames.EncodeResume(Long(f["lastReceived"]), f["secret"]?.GetValue<string>());
            case "resumed": return ResumableFrames.EncodeResumed(Long(f["lastReceived"]));
            case "noresume": return ResumableFrames.EncodeNoResume();
            case "end": return ResumableFrames.EncodeEnd();
            case "refuse": return ResumableFrames.EncodeRefuse(f["code"]?.GetValue<string>());
            default: throw new InvalidOperationException("an encode case of a kind the fixtures do not use");
        }
    }

    /// <summary>A frame as the fixtures write it: the payload as text or hex, or by its size when the case pads it.</summary>
    private static JsonObject FrameJson(ResumableFrame f, bool padded) => f switch
    {
        DataFrame d when padded => new JsonObject
        {
            ["kind"] = "data", ["seq"] = d.Seq, ["ack"] = d.Ack, [d.Text ? "textBytes" : "binaryBytes"] = d.Payload.Length,
        },
        DataFrame d => new JsonObject
        {
            ["kind"] = "data", ["seq"] = d.Seq, ["ack"] = d.Ack,
            [d.Text ? "text" : "binary"] = d.Text ? Encoding.UTF8.GetString(d.Payload.Span) : Convert.ToHexString(d.Payload.Span).ToLowerInvariant(),
        },
        AckFrame a => new JsonObject { ["kind"] = "ack", ["ack"] = a.Ack },
        // The secret is not in what a ResumeFrame prints; the fixtures name it as a field.
        ResumeFrame r => new JsonObject { ["kind"] = "resume", ["lastReceived"] = r.LastReceived, ["secret"] = r.Secret },
        ResumedFrame r => new JsonObject { ["kind"] = "resumed", ["lastReceived"] = r.LastReceived },
        NoResumeFrame => new JsonObject { ["kind"] = "noresume" },
        EndFrame => new JsonObject { ["kind"] = "end" },
        RefuseFrame r => new JsonObject { ["kind"] = "refuse", ["code"] = r.Code },
        _ => throw new InvalidOperationException("a frame of a kind this test does not know"),
    };

    private static JsonObject OfferJson(ChannelOffer o)
    {
        var j = new JsonObject
        {
            ["channelFeatures"] = new JsonArray(o.ChannelFeatures.Select(t => (JsonNode?)JsonValue.Create(t)).ToArray()),
            ["resumable"] = o.Resumable,
        };
        if (o.ChannelSecret is not null) j["channelSecret"] = o.ChannelSecret;
        return j;
    }

    // ---- window

    private static void WindowCase(JsonObject c, string name)
    {
        var w = new ResumableWindow<object?>(c["cap"]?.GetValue<long>(), c["secret"]?.GetValue<string>());
        var steps = c["steps"]!.AsArray();
        for (var i = 0; i < steps.Count; i++)
        {
            var s = steps[i]!.AsObject();
            var got = Step(w, s);
            var actual = got["error"] is not null ? got : got["value"];
            Assert.True(Same(s["expect"], actual), $"\"{name}\" step {i} ({s["op"]}): expected {s["expect"]?.ToJsonString()}, got {actual?.ToJsonString() ?? "null"}");
        }
    }

    private static JsonObject Step(ResumableWindow<object?> w, JsonObject s) => (JsonObject)Outcome(() =>
    {
        long N(string field) => s[field]!.GetValue<long>();
        switch (s["op"]!.GetValue<string>())
        {
            case "send":
                var sent = w.Send(N("bytes"));
                var o = new JsonObject { ["seq"] = sent.Seq, ["ack"] = sent.Ack };
                if (sent.NoResume) o["noresume"] = true;
                return o;
            case "receive": return w.Receive(N("seq"), N("ack"), N("bytes")) == ReceiveResult.Deliver ? "deliver" : "duplicate";
            case "ack": return new JsonObject { ["releasedBytes"] = w.Ack(N("ack")) };
            case "ackDue": return w.AckDue() switch { AckDue.Now => "now", AckDue.Soon => "soon", _ => "none" };
            case "takeAck": return w.TakeAck();
            case "drop": return new JsonObject { ["resume"] = w.Drop() };
            case "reconnect": return new JsonObject { ["lastReceived"] = w.Reconnect() };
            case "resumed":
                var r = w.Resumed(N("lastReceived"));
                return new JsonObject { ["replay"] = Longs(r.Replay), ["replayBytes"] = r.ReplayBytes };
            case "resume":
                var m = w.Resume(N("lastReceived"), s["secret"]!.GetValue<string>());
                return new JsonObject { ["lastReceived"] = m.LastReceived, ["replay"] = Longs(m.Replay), ["replayBytes"] = m.ReplayBytes };
            case "giveUp": return new JsonObject { ["noresume"] = w.GiveUp() };
            case "noresume": return new JsonObject { ["releasedBytes"] = w.PeerGaveUp() };
            case "end":
                w.End();
                return null;
            case "state":
                var st = w.State;
                return new JsonObject
                {
                    ["phase"] = st.Phase switch { ResumePhase.Open => "open", ResumePhase.Disconnected => "disconnected", ResumePhase.Resuming => "resuming", _ => "ended" },
                    ["resumable"] = st.Resumable, ["lastSent"] = st.LastSent, ["peerAcked"] = st.PeerAcked, ["lastReceived"] = st.LastReceived,
                    ["retainedFrames"] = st.RetainedFrames, ["retainedBytes"] = st.RetainedBytes, ["pendingAckBytes"] = st.PendingAckBytes,
                };
            default: throw new InvalidOperationException($"unknown op {s["op"]}");
        }
    });

    private static JsonArray Longs(IEnumerable<long> list) => new(list.Select(v => (JsonNode?)JsonValue.Create(v)).ToArray());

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
                    JsonValueKind.Number => decimal.Parse(a.ToJsonString(), System.Globalization.CultureInfo.InvariantCulture)
                        == decimal.Parse(b.ToJsonString(), System.Globalization.CultureInfo.InvariantCulture),
                    _ => true,
                };
        }
    }

    // ---- the codec

    [Fact]
    public void The_channel_secret_is_not_in_what_a_frame_an_offer_or_a_window_prints()
    {
        var f = (ResumeFrame)ResumableFrames.Decode(ResumableFrames.EncodeResume(4, S1));
        Assert.Equal(S1, f.Secret);
        Assert.DoesNotContain("rpa_ch_", f.ToString());
        var o = ResumableFrames.ParseChannelOffer(new JsonObject { ["channelFeatures"] = new JsonArray("resumable-channel"), ["channelSecret"] = S1 }, resume: false);
        Assert.Equal(S1, o.ChannelSecret);
        Assert.DoesNotContain("rpa_ch_", o.ToString());
        var w = new ResumableWindow<object?>(secret: S1);
        Assert.DoesNotContain("rpa_ch_", w.ToString() + w.State);
    }

    [Fact]
    public void An_error_never_names_a_value_it_was_given()
    {
        var e = Assert.Throws<ResumableChannelException>(() => ResumableFrames.EncodeResume(0, "rpa_ck_" + S1[7..]));
        Assert.DoesNotContain("Mz", e.Message);
    }

    [Fact]
    public void A_payload_is_a_view_of_the_message_not_a_copy()
    {
        var message = ResumableFrames.EncodeData(1, 0, new byte[] { 1, 2, 3 }, text: false);
        var d = (DataFrame)ResumableFrames.Decode(message);
        Assert.True(System.Runtime.InteropServices.MemoryMarshal.TryGetArray(d.Payload, out var segment));
        Assert.Same(message, segment.Array);
    }

    [Fact]
    public void Channel_secrets_are_compared_in_full()
    {
        Assert.True(ResumableFrames.SecretMatches(S1, S1));
        Assert.False(ResumableFrames.SecretMatches(S1, S1[..^1] + "N"));
        Assert.False(ResumableFrames.SecretMatches(S1, S1[..^1]));
        Assert.False(ResumableFrames.SecretMatches(S1, S1 + "M"));
    }

    [Fact]
    public void The_window_keeps_what_the_transport_gave_it_for_each_seq()
    {
        var w = new ResumableWindow<string>();
        w.Send(5, "one");
        w.Send(5, "two");
        w.Drop();
        w.Reconnect();
        var r = w.Resumed(1);
        Assert.Equal(new[] { "two" }, r.Replay.Select(seq => w.Kept(seq)));
        Assert.Null(w.Kept(1));
    }

    // ---- property-style tests: two windows over a link that drops at random points

    private abstract record Wire;
    private sealed record WData(long Seq, long Ack, long Bytes, int Id) : Wire;
    private sealed record WAck(long Ack) : Wire;
    private sealed record WResume(long LastReceived, string Secret) : Wire;
    private sealed record WResumed(long LastReceived) : Wire;
    private sealed record WNoResume : Wire;

    private sealed record Item(int Id, long Ack);

    private sealed class Run
    {
        public readonly List<int> SentE = [], SentM = [], GotE = [], GotM = [];
        public string? Ended;
        public string? Refused;
        public int Drops;
    }

    /// <summary>As resumable.test.ts simulate(): the engine (E) and the machine (M) send to each other over a link that
    /// keeps order and drops at random points, losing what was in flight; the engine resumes as the document says.</summary>
    private static Run Simulate(int seed, long cap, int steps, int maxBytes, double dropRate)
    {
        var rnd = new Random(seed);
        var e = new ResumableWindow<Item>(cap);
        var m = new ResumableWindow<Item>(cap, S1);
        var toM = new Queue<Wire>();
        var toE = new Queue<Wire>();
        var run = new Run();
        var linkUp = true;
        var nextId = 1;
        bool Transmitting(ResumableWindow<Item> w) => linkUp && w.State.Phase == ResumePhase.Open;

        void SendFrom(ResumableWindow<Item> w, Queue<Wire> output, List<int> log)
        {
            if (w.State.Phase == ResumePhase.Ended) return;
            var id = nextId++;
            var bytes = 1 + rnd.Next(maxBytes);
            var r = w.Send(bytes, new Item(id, w.State.LastReceived));
            log.Add(id);
            if (!Transmitting(w)) return;
            if (r.NoResume) output.Enqueue(new WNoResume());
            output.Enqueue(new WData(r.Seq, r.Ack, bytes, id));
        }
        void Replay(ResumableWindow<Item> w, Queue<Wire> output, IReadOnlyList<long> seqs)
        {
            // A frame sent again carries the ack it was written with: stale, and harmless.
            foreach (var seq in seqs)
            {
                var item = w.Kept(seq)!;
                output.Enqueue(new WData(seq, item.Ack, 0, item.Id));
            }
        }
        void Deliver(ResumableWindow<Item> w, Wire f, List<int> log, Queue<Wire> reply)
        {
            switch (f)
            {
                case WData d:
                    if (w.Receive(d.Seq, d.Ack, Math.Max(1, d.Bytes)) == ReceiveResult.Deliver) log.Add(d.Id);
                    break;
                case WAck a: w.Ack(a.Ack); break;
                case WNoResume: w.PeerGaveUp(); break;
                case WResumed r: Replay(w, reply, w.Resumed(r.LastReceived).Replay); break;
                case WResume r:
                    try
                    {
                        var res = w.Resume(r.LastReceived, r.Secret);
                        reply.Enqueue(new WResumed(res.LastReceived));
                        Replay(w, reply, res.Replay);
                    }
                    catch (ResumableChannelException ex)
                    {
                        run.Refused = ex.Code;
                        run.Ended = "refused";
                    }
                    break;
            }
        }
        void Step()
        {
            var r = rnd.NextDouble();
            if (linkUp && r < dropRate)
            {
                toM.Clear();
                toE.Clear();
                linkUp = false;
                run.Drops++;
                // A machine that gave up resume lets the channel go at the drop; the engine's resume is then refused.
                m.Drop();
                if (!e.Drop()) run.Ended = "engine gave up";
                return;
            }
            if (!linkUp)
            {
                if (r < 0.5)
                {
                    linkUp = true;
                    toM.Enqueue(new WResume(e.Reconnect(), S1));
                }
                else if (r < 0.7) SendFrom(e, toM, run.SentE);
                else if (r < 0.9) SendFrom(m, toE, run.SentM);
                return;
            }
            if (r < 0.2) SendFrom(e, toM, run.SentE);
            else if (r < 0.4) SendFrom(m, toE, run.SentM);
            else if (r < 0.65 && toM.Count > 0) Deliver(m, toM.Dequeue(), run.GotM, toE);
            else if (r < 0.9 && toE.Count > 0) Deliver(e, toE.Dequeue(), run.GotE, toM);
            else if (r < 0.95 && Transmitting(e) && e.AckDue() != AckDue.None) toM.Enqueue(new WAck(e.TakeAck()));
            else if (Transmitting(m) && m.AckDue() != AckDue.None) toE.Enqueue(new WAck(m.TakeAck()));
            if (cap < long.MaxValue && rnd.NextDouble() < 0.01 && Transmitting(e) && e.State.Resumable)
            {
                // The engine over its budget gives up resume.
                e.GiveUp();
                toM.Enqueue(new WNoResume());
            }
        }

        for (var i = 0; i < steps && run.Ended is null; i++)
        {
            Step();
            if (run.Ended is null && e.State.Phase == ResumePhase.Ended) run.Ended = "engine gave up";
            Assert.True(e.State.RetainedBytes <= cap && m.State.RetainedBytes <= cap);
            // At every point: what a side received is the start of what the other sent, each once and in order.
            Assert.Equal(run.SentE.Take(run.GotM.Count), run.GotM);
            Assert.Equal(run.SentM.Take(run.GotE.Count), run.GotE);
        }
        // No more drops: let everything arrive.
        for (var i = 0; i < 100_000 && run.Ended is null && (!linkUp || toM.Count > 0 || toE.Count > 0 || e.State.Phase != ResumePhase.Open); i++)
        {
            if (!linkUp)
            {
                linkUp = true;
                toM.Enqueue(new WResume(e.Reconnect(), S1));
            }
            else if (toM.Count > 0) Deliver(m, toM.Dequeue(), run.GotM, toE);
            else if (toE.Count > 0) Deliver(e, toE.Dequeue(), run.GotE, toM);
        }
        return run;
    }

    [Fact]
    public void Over_random_drops_every_frame_arrives_exactly_once_and_in_order()
    {
        var drops = 0;
        for (var seed = 1; seed <= 300; seed++)
        {
            var r = Simulate(seed, long.MaxValue, 400, 1000, 0.04);
            Assert.True(r.Ended is null, $"seed {seed}: {r.Ended}");
            Assert.True(r.SentE.SequenceEqual(r.GotM), $"seed {seed}: the machine got every engine message once");
            Assert.True(r.SentM.SequenceEqual(r.GotE), $"seed {seed}: the engine got every machine message once");
            drops += r.Drops;
        }
        Assert.True(drops > 1000, $"{drops} drops");
    }

    [Fact]
    public void Over_random_drops_a_channel_that_gave_up_never_delivers_twice_and_ends_instead_of_resuming()
    {
        var endings = new SortedSet<string>(StringComparer.Ordinal);
        var refusals = new SortedSet<string>(StringComparer.Ordinal);
        for (var seed = 1; seed <= 300; seed++)
        {
            var r = Simulate(seed, 4000, 400, 1500, 0.04);
            Assert.Equal(r.SentE.Take(r.GotM.Count), r.GotM);
            Assert.Equal(r.SentM.Take(r.GotE.Count), r.GotE);
            if (r.Ended is not null) endings.Add(r.Ended);
            else
            {
                Assert.Equal(r.SentE, r.GotM);
                Assert.Equal(r.SentM, r.GotE);
            }
            if (r.Refused is not null) refusals.Add(r.Refused);
        }
        Assert.Equal(new[] { "engine gave up", "refused" }, endings);
        Assert.Equal(new[] { "resume_lost" }, refusals);
    }
}
