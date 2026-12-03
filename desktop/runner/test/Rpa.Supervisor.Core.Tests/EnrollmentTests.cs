using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>Enrollment against an RPA Control in memory (a fake HTTP handler): the request (POST /v1/enroll with the
/// proof over the audience, the name, the public key and the token's hash, made with the new key), the answer, the
/// refusals, and the token kept out of every log line and message. And connection.json, the settings it leaves.</summary>
public sealed class EnrollmentTests : IDisposable
{
    // A synthetic token in the protocol's format (rpa_et_ and 32 bytes in base64url, of low entropy so the secret scan passes it).
    private const string Token = "rpa_et_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private static readonly Uri Service = new("https://RPA.Example.com/");

    private readonly EcdsaMachineKey _key = new(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
    private readonly string _logFile = Path.Combine(Path.GetTempPath(), $"rpa-enroll-{Guid.NewGuid():N}.log");
    private readonly FileSupervisorLog _log;

    public EnrollmentTests() =>
        _log = new FileSupervisorLog(_logFile, new FakeTimeProvider(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture)));

    public void Dispose()
    {
        _key.Dispose();
        File.Delete(_logFile);
    }

    private string LogText() => File.Exists(_logFile) ? File.ReadAllText(_logFile) : "";

    private static string Answer(string status) =>
        new JsonObject { ["machineId"] = MachineId, ["name"] = "BOTPC-01", ["pool"] = "default", ["status"] = status }.ToJsonString();

    private Task<EnrollAnswer> EnrollAsync(FakeHandler handler) =>
        Enrollment.EnrollAsync(new HttpMessageInvoker(handler), Service, Token, "BOTPC-01", _key, _log, CancellationToken.None);

    [Fact]
    public async Task The_request_carries_the_new_key_and_a_proof_over_the_audience_name_key_and_token_hash()
    {
        var handler = new FakeHandler(HttpStatusCode.OK, Answer("active"));

        await EnrollAsync(handler);

        Assert.Equal(HttpMethod.Post, handler.Method);
        Assert.Equal("https://rpa.example.com/v1/enroll", handler.Url!.AbsoluteUri);
        Assert.Equal("application/json", handler.ContentType);
        var body = JsonNode.Parse(handler.Body!)!.AsObject();
        Assert.Equal(Token, (string?)body["token"]);
        Assert.Equal("BOTPC-01", (string?)body["name"]);
        Assert.Equal(_key.PublicKey, (string?)body["publicKey"]);
        Assert.Null(body["currentKeyProof"]);

        var tokenHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Token))).ToLowerInvariant();
        var text = $"rpa-control/1\nenroll\nrpa.example.com:443\nBOTPC-01\n{_key.PublicKey}\n{tokenHash}";
        Assert.True(ControlSignatures.Verify(_key.PublicKey, text, (string?)body["proof"]));
        // Bound to this RPA Control and this token.
        Assert.False(ControlSignatures.Verify(_key.PublicKey, text.Replace("rpa.example.com:443", "rpa.example.org:443", StringComparison.Ordinal), (string?)body["proof"]));
        Assert.False(ControlSignatures.Verify(_key.PublicKey, text.Replace(tokenHash, new string('0', 64), StringComparison.Ordinal), (string?)body["proof"]));
    }

    [Fact]
    public async Task The_answer_gives_the_machine_id_and_an_active_status()
    {
        var answer = await EnrollAsync(new FakeHandler(HttpStatusCode.OK, Answer("active")));

        Assert.Equal(new EnrollAnswer(MachineId, "BOTPC-01", "default", "active"), answer);
        Assert.True(Enrollment.IsActive(answer));
        Assert.Contains($"machine id {MachineId}", LogText(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("pending")]
    [InlineData("approved")]
    [InlineData("Active")]
    public async Task A_status_other_than_active_counts_as_not_active(string status)
    {
        var answer = await EnrollAsync(new FakeHandler(HttpStatusCode.OK, Answer(status)));

        Assert.Equal(status, answer.Status);
        Assert.False(Enrollment.IsActive(answer));
    }

    [Fact]
    public async Task A_refusal_names_RPA_Controls_code_and_neither_the_message_nor_the_token()
    {
        var body = new JsonObject { ["error"] = "name_taken", ["message"] = $"spoofed {Token}" }.ToJsonString();

        var e = await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(new FakeHandler(HttpStatusCode.Conflict, body)));

        Assert.Equal("name_taken", e.Code);
        Assert.Equal(409, e.Status);
        Assert.Contains("name_taken", e.Message, StringComparison.Ordinal);
        var leaked = e.ToString().Contains(Token, StringComparison.Ordinal) || e.Message.Contains("spoofed", StringComparison.Ordinal);
        Assert.False(leaked, "the refusal holds the token or RPA Control's message");
    }

    private const string NotLeader = "{\"error\":\"not_leader\",\"message\":\"This replica does not lead.\"}";

    private static FakeTimeProvider Clock() => new(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));

    private Task<EnrollAnswer> EnrollAsync(FakeHandler handler, FakeTimeProvider time, double random = 0) =>
        Enrollment.EnrollAsync(new HttpMessageInvoker(handler), Service, Token, "BOTPC-01", _key, _tries, CancellationToken.None, time, () => random);

    // The log of the tests below, in memory: they read it while the enrollment runs.
    private readonly RecordingLog _tries = new();

    // How many times the enrollment said it sends the request again (logged just before it waits).
    private int Retries() => _tries.Infos.Count(l => l.Contains("it sends it again in", StringComparison.Ordinal));

    private string TriesLog() => string.Join('\n', _tries.Infos.Concat(_tries.Failures.Select(f => f.Message)));

    [Fact]
    public async Task A_503_not_leader_is_sent_again_on_a_new_connection_250_ms_later_with_the_same_body_and_then_enrolls()
    {
        var time = Clock();
        var handler = new FakeHandler(HttpStatusCode.OK, Answer("active"));
        handler.First.Enqueue((HttpStatusCode.ServiceUnavailable, NotLeader));
        handler.First.Enqueue((HttpStatusCode.ServiceUnavailable, NotLeader));

        var enrolling = EnrollAsync(handler, time);
        for (var n = 1; n <= 2; n++)
        {
            await Wait.PollUntil(() => Retries() == n);
            time.Advance(TimeSpan.FromMilliseconds(249));
            Assert.Equal(n, handler.Requests);
            time.Advance(TimeSpan.FromMilliseconds(1));
        }
        var answer = await enrolling.WaitAsync(Patience.Limit);

        Assert.Equal(MachineId, answer.MachineId);
        Assert.Equal(3, handler.Requests);
        // The same enrollment each time: one body (the token, the name, the key made once, its proof), each request on a
        // connection of its own.
        Assert.Single(handler.Bodies.Distinct());
        Assert.All(handler.ConnectionClose, Assert.True);
        var log = TriesLog();
        Assert.Contains("RPA Control answered the enrollment as BOTPC-01 with HTTP 503 not_leader (the replica it reached does not lead); it sends it again in 250 ms.", log, StringComparison.Ordinal);
        Assert.DoesNotContain(Token["rpa_et_".Length..], log, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_503_not_leader_until_the_enrollments_60_s_are_over_ends_it_and_names_the_code()
    {
        var time = Clock();
        var handler = new FakeHandler(HttpStatusCode.ServiceUnavailable, NotLeader);

        var enrolling = EnrollAsync(handler, time);
        // Tries 250 ms apart at random 0: at 0, 250, ..., 59,750 ms; the next would start as the 60 s are over.
        for (var n = 1; n < 240; n++)
        {
            await Wait.PollUntil(() => Retries() == n);
            time.Advance(TimeSpan.FromMilliseconds(250));
        }
        var e = await Assert.ThrowsAsync<EnrollmentException>(() => enrolling.WaitAsync(Patience.Limit));

        Assert.Equal(240, handler.Requests);
        Assert.Equal(503, e.Status);
        Assert.Equal("not_leader", e.Code);
        Assert.Equal("RPA Control at rpa.example.com:443 refused the enrollment as BOTPC-01: HTTP 503 not_leader to all 240 tries within 60 s (no replica it reached leads).", e.Message);
        Assert.Single(handler.Bodies.Distinct());
    }

    [Theory]
    [InlineData(HttpStatusCode.ServiceUnavailable, "<html>no backend</html>")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "{\"error\":\"internal_error\",\"message\":\"\"}")]
    [InlineData(HttpStatusCode.InternalServerError, "{\"error\":\"internal_error\",\"message\":\"\"}")]
    [InlineData(HttpStatusCode.InternalServerError, NotLeader)]
    [InlineData(HttpStatusCode.TooManyRequests, "{\"error\":\"rate_limited\",\"message\":\"\"}")]
    [InlineData(HttpStatusCode.BadGateway, "<html>proxy</html>")]
    public async Task Only_503_not_leader_is_sent_again_any_other_answer_ends_the_enrollment_after_one_request(HttpStatusCode status, string body)
    {
        var handler = new FakeHandler(status, body);

        var e = await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(handler, Clock()));

        Assert.Equal(1, handler.Requests);
        Assert.Equal((int)status, e.Status);
    }

    [Fact]
    public async Task A_connection_that_breaks_after_a_503_not_leader_ends_the_enrollment()
    {
        var time = Clock();
        var handler = new FakeHandler(new HttpRequestException("reset"));
        handler.First.Enqueue((HttpStatusCode.ServiceUnavailable, NotLeader));

        var enrolling = EnrollAsync(handler, time);
        await Wait.PollUntil(() => Retries() == 1);
        time.Advance(TimeSpan.FromMilliseconds(250));
        var e = await Assert.ThrowsAsync<EnrollmentException>(() => enrolling.WaitAsync(Patience.Limit));

        Assert.Equal(2, handler.Requests);
        Assert.StartsWith("RPA Control at rpa.example.com:443 could not be reached", e.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_request_with_no_answer_after_a_503_not_leader_ends_at_the_enrollments_60_s()
    {
        var time = Clock();
        var handler = new FakeHandler(HttpStatusCode.OK, Answer("active")) { Silent = true };
        handler.First.Enqueue((HttpStatusCode.ServiceUnavailable, NotLeader));

        var enrolling = EnrollAsync(handler, time);
        await Wait.PollUntil(() => Retries() == 1);
        time.Advance(TimeSpan.FromMilliseconds(250));
        await Wait.PollUntil(() => handler.Requests == 2);
        time.Advance(TimeSpan.FromMilliseconds(59_749));
        Assert.False(enrolling.IsCompleted);
        time.Advance(TimeSpan.FromMilliseconds(1));

        var e = await Assert.ThrowsAsync<EnrollmentException>(() => enrolling.WaitAsync(Patience.Limit));
        Assert.StartsWith("RPA Control at rpa.example.com:443 did not answer the enrollment as BOTPC-01 within 60 s.", e.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task An_answer_that_is_not_RPA_Controls_is_refused_by_its_status()
    {
        var e = await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(new FakeHandler(HttpStatusCode.BadGateway, "<html>proxy</html>")));
        Assert.Null(e.Code);
        Assert.Equal(502, e.Status);

        e = await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(new FakeHandler(HttpStatusCode.OK, "{\"machineId\":\"bad id\"}")));
        Assert.Equal(200, e.Status);
    }

    [Fact]
    public async Task The_token_is_in_no_log_line_and_no_message()
    {
        await EnrollAsync(new FakeHandler(HttpStatusCode.OK, Answer("pending")));
        await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(new FakeHandler(HttpStatusCode.Unauthorized, "{\"error\":\"unauthorized\",\"message\":\"no\"}")));
        await Assert.ThrowsAsync<EnrollmentException>(() => EnrollAsync(new FakeHandler(new HttpRequestException("down"))));

        var log = LogText();
        Assert.NotEqual("", log);
        var leaked = log.Contains(Token, StringComparison.Ordinal) || log.Contains(Token["rpa_et_".Length..], StringComparison.Ordinal);
        Assert.False(leaked, "the log holds the enrollment token");
    }

    [Theory]
    [InlineData("rpa_ck_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM")]
    [InlineData("rpa_et_short")]
    [InlineData("")]
    public async Task A_token_that_is_not_an_enrollment_token_is_refused_before_anything_is_sent(string token)
    {
        var handler = new FakeHandler(HttpStatusCode.OK, Answer("active"));

        var e = await Assert.ThrowsAsync<EnrollmentException>(() =>
            Enrollment.EnrollAsync(new HttpMessageInvoker(handler), Service, token, "BOTPC-01", _key, _log, CancellationToken.None));

        Assert.Null(handler.Method);
        var leaked = token.Length > 0 && e.Message.Contains(token, StringComparison.Ordinal);
        Assert.False(leaked, "the refusal holds the token");
    }

    [Fact]
    public async Task An_enrollment_RPA_Control_does_not_answer_within_60_s_ends_and_says_it_may_have_gone_through()
    {
        var time = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-02T09:00:00Z", CultureInfo.InvariantCulture));
        var handler = new FakeHandler(HttpStatusCode.OK, Answer("active")) { Silent = true };

        var enrolling = Enrollment.EnrollAsync(new HttpMessageInvoker(handler), Service, Token, "BOTPC-01", _key, _log, CancellationToken.None, time);
        await Wait.PollUntil(() => handler.Body is not null);
        time.Advance(TimeSpan.FromMilliseconds(59_999));
        Assert.False(enrolling.IsCompleted);
        time.Advance(TimeSpan.FromMilliseconds(1));

        var e = await Assert.ThrowsAsync<EnrollmentException>(() => enrolling.WaitAsync(Patience.Limit));
        Assert.Equal("RPA Control at rpa.example.com:443 did not answer the enrollment as BOTPC-01 within 60 s. It may have enrolled the machine all the same: " +
            "see whether control machines on RPA Control lists BOTPC-01 before you enroll it again.", e.Message);
        Assert.Contains("did not answer the enrollment as BOTPC-01 within 60 s.", LogText(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("http://localhost")]
    [InlineData("http://127.0.0.1:8080")]
    [InlineData("ws://localhost:8080")]
    [InlineData("http://rpa.example.com")]
    [InlineData("ftp://rpa.example.com")]
    [InlineData("rpa.example.com")]
    public void An_enrollment_takes_no_URL_the_connector_does_not_dial(string url)
    {
        var e = Assert.Throws<EnrollmentException>(() => Enrollment.ServiceUrl(url));

        Assert.Equal("RPA Control's URL is not one: give its https address, such as https://rpa.example.com", e.Message);
    }

    [Theory]
    [InlineData("https://rpa.example.com")]
    [InlineData("wss://rpa.example.com:8443")]
    public void An_enrollment_takes_an_https_or_wss_URL(string url) =>
        Assert.Equal(new Uri(url), Enrollment.ServiceUrl(url));

    [Fact]
    public void Connection_settings_read_back_as_written()
    {
        var settings = new ConnectionSettings(new Uri("https://rpa.example.com:8443/"), MachineId, "rpa-machine-0a1b2c3d");

        var text = ConnectionFile.Write(settings);

        Assert.Equal(settings, ConnectionFile.Read(text));
        var o = JsonNode.Parse(text)!.AsObject();
        Assert.Equal("https://rpa.example.com:8443/", (string?)o["url"]);
        Assert.Equal(MachineId, (string?)o["machineId"]);
        Assert.Equal("rpa-machine-0a1b2c3d", (string?)o["keyName"]);
        // The CA pinned at enrollment (as PEM) and the proxy: ProxySettingsTests has the rest.
        using var ca = TestCa.Create("CN=RPA test CA");
        var withExtras = new ConnectionSettings(new Uri("https://rpa.example.com/"), MachineId, "k", ca.Certificate.ExportCertificatePem(), "http://proxy:3128");
        Assert.Equal(withExtras, ConnectionFile.Read(ConnectionFile.Write(withExtras)));
    }

    [Theory]
    [InlineData("{}", "url")]
    [InlineData("{\"url\":\"http://rpa.example.com\",\"machineId\":\"m\",\"keyName\":\"k\"}", "url")]
    [InlineData("{\"url\":\"https://rpa.example.com\",\"machineId\":\"bad id\",\"keyName\":\"k\"}", "machineId")]
    [InlineData("{\"url\":\"https://rpa.example.com\",\"machineId\":\"m\",\"keyName\":\"../k\"}", "keyName")]
    [InlineData("{\"url\":\"https://rpa.example.com\",\"machineId\":\"m\",\"keyName\":\"k\",\"proxy\":3}", "proxy")]
    [InlineData("not json", "connection.json")]
    public void Connection_settings_that_are_wrong_are_refused_by_field(string text, string field)
    {
        var e = Assert.Throws<InvalidDataException>(() => ConnectionFile.Read(text));
        Assert.Contains(field, e.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Install_json_switches_to_outbound_and_keeps_its_other_fields()
    {
        var install = "{\"mode\":\"unattended\",\"user\":\"rpa-bot\",\"runnerPort\":8765,\"connection\":\"inbound\"}";

        var outbound = InstallFile.WithOutbound(install);

        Assert.True(InstallFile.IsOutbound(outbound));
        var o = JsonNode.Parse(outbound)!.AsObject();
        Assert.Equal("unattended", (string?)o["mode"]);
        Assert.Equal("rpa-bot", (string?)o["user"]);
        Assert.Equal(8765, (int?)o["runnerPort"]);
        Assert.True(InstallFile.IsOutbound(InstallFile.WithOutbound("{\"runnerPort\":8765}")));
    }

    /// <summary>RPA Control's enrollment in memory: records the request, answers with a status and body or throws.</summary>
    private sealed class FakeHandler : HttpMessageHandler
    {
        private readonly HttpStatusCode _status;
        private readonly string _answer = "";
        private readonly Exception? _failure;

        public FakeHandler(HttpStatusCode status, string answer) => (_status, _answer) = (status, answer);

        public FakeHandler(Exception failure) => _failure = failure;

        /// <summary>The request is taken and never answered.</summary>
        public bool Silent { get; init; }

        public HttpMethod? Method { get; private set; }
        public Uri? Url { get; private set; }
        public string? ContentType { get; private set; }
        public string? Body { get; private set; }

        /// <summary>How many requests it took.</summary>
        public int Requests { get; private set; }

        /// <summary>Answers given, in order, before the one the handler was made with.</summary>
        public Queue<(HttpStatusCode Status, string Answer)> First { get; } = new();

        /// <summary>Every request's body, and whether it asked for its connection to be closed after the answer.</summary>
        public List<string?> Bodies { get; } = [];
        public List<bool> ConnectionClose { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests++;
            Method = request.Method;
            Url = request.RequestUri;
            ContentType = request.Content?.Headers.ContentType?.MediaType;
            Body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            Bodies.Add(Body);
            ConnectionClose.Add(request.Headers.ConnectionClose == true);
            if (First.TryDequeue(out var first))
                return new HttpResponseMessage(first.Status) { Content = new StringContent(first.Answer, Encoding.UTF8, "application/json") };
            if (_failure is not null) throw _failure;
            if (Silent) await Task.Delay(Timeout.Infinite, cancellationToken);
            return new HttpResponseMessage(_status) { Content = new StringContent(_answer, Encoding.UTF8, "application/json") };
        }
    }
}
