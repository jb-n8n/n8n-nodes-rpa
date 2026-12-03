using System.Net;
using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Rpa.Runner.Core.Server;

namespace Rpa.Runner.Core.Tests;

public sealed class ServerTests : IAsyncLifetime
{
    // Synthetic and low-entropy on purpose: not a secret.
    private static readonly string GoodToken = new('t', 32);
    private readonly string _dir = Directory.CreateTempSubdirectory("rpa-server-").FullName;
    private RunnerHost _host = null!;
    private readonly FakeDesktop _desktop = new();
    private readonly FakeProcessHost _processes = new();
    private static readonly string AppPath = Path.Combine(Path.GetTempPath(), "erp", "ErpDemo.exe");

    public async Task InitializeAsync()
    {
        var policy = Path.Combine(_dir, "policy.json");
        var app = System.Text.Json.JsonSerializer.Serialize(AppPath);
        File.WriteAllText(policy, $$"""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{app}} }] }""");
        var options = RunnerOptions.Parse(["--port", "0", "--bind", "127.0.0.1", "--data-dir", _dir, "--policy", policy],
            name => name == "RPA_RUNNER_TOKEN" ? GoodToken : null);
        _host = await RunnerHost.StartAsync(options, _desktop, _processes, new NoKeyProtection(), TimeProvider.System,
            RunnerLog.Silent, "0.1.0-test");
    }

    public async Task DisposeAsync()
    {
        await _host.DisposeAsync();
        Directory.Delete(_dir, true);
    }

    private Uri Url => new($"wss://127.0.0.1:{_host.Port}/rpa/v1");

    private ClientWebSocket Client(string? token, string? pin = null)
    {
        var ws = new ClientWebSocket();
        if (token is not null) ws.Options.SetRequestHeader("Authorization", $"Bearer {token}");
        pin ??= _host.Fingerprint;
        ws.Options.RemoteCertificateValidationCallback = (_, cert, _, _) =>
            cert is not null && string.Equals(Fingerprint(cert.GetRawCertData()), pin, StringComparison.Ordinal);
        ws.Options.CollectHttpResponseDetails = true;
        return ws;
    }

    private static string Fingerprint(byte[] der) => string.Join(':', SHA256.HashData(der).Select(b => b.ToString("X2")));

    [Fact]
    public void The_fingerprint_is_uppercase_colon_separated_sha256()
    {
        Assert.Matches(new Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$"), _host.Fingerprint);
    }

    [Fact]
    public void The_fingerprint_is_written_beside_the_certificate_for_the_RPA_Supervisor_to_pin()
    {
        var path = Path.Combine(_dir, CertificateStore.FingerprintFileName);

        Assert.Equal(_host.Fingerprint, File.ReadAllText(path));
        Assert.DoesNotContain(Directory.GetFiles(_dir), f => f.EndsWith(".new", StringComparison.Ordinal));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
    }

    [Fact]
    public async Task Hello_over_wss_with_the_token_and_the_pinned_certificate()
    {
        using var ws = Client(GoodToken);
        await ws.ConnectAsync(Url, default);
        var resp = await Call(ws, """{"jsonrpc":"2.0","id":7,"method":"hello","params":{}}""");
        Assert.Equal(7, resp["id"]!.GetValue<int>());
        Assert.Equal(1, resp["result"]!["protocol"]!.GetValue<int>());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("wrong-token-wrong-token-wrong")]
    [InlineData("")]
    public async Task A_wrong_or_missing_token_gets_401_and_no_upgrade(string? token)
    {
        using var ws = Client(token);
        await Assert.ThrowsAsync<WebSocketException>(() => ws.ConnectAsync(Url, default));
        Assert.Equal(HttpStatusCode.Unauthorized, ws.HttpStatusCode);
    }

    [Fact]
    public async Task Requests_without_websocket_upgrade_also_need_the_token()
    {
        using var handler = new HttpClientHandler { ServerCertificateCustomValidationCallback = (_, _, _, _) => true };
        using var http = new HttpClient(handler);
        var r = await http.GetAsync($"https://127.0.0.1:{_host.Port}/rpa/v1");
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await http.GetAsync($"https://127.0.0.1:{_host.Port}/")).StatusCode);
    }

    [Fact]
    public async Task Plain_ws_is_refused()
    {
        using var ws = new ClientWebSocket();
        ws.Options.SetRequestHeader("Authorization", $"Bearer {GoodToken}");
        await Assert.ThrowsAnyAsync<Exception>(() => ws.ConnectAsync(new Uri($"ws://127.0.0.1:{_host.Port}/rpa/v1"), default));
        Assert.NotEqual(WebSocketState.Open, ws.State);
    }

    [Fact]
    public async Task A_client_pinning_another_fingerprint_never_sends_the_token()
    {
        using var ws = Client(GoodToken, pin: string.Join(':', Enumerable.Repeat("00", 32)));
        await Assert.ThrowsAnyAsync<Exception>(() => ws.ConnectAsync(Url, default));
        Assert.NotEqual(HttpStatusCode.Unauthorized, ws.HttpStatusCode); // TLS failed before any HTTP
    }

    [Fact]
    public async Task Responses_echo_ids_and_requests_can_overlap()
    {
        using var ws = Client(GoodToken);
        await ws.ConnectAsync(Url, default);
        await Send(ws, """{"jsonrpc":"2.0","id":"a","method":"hello"}""");
        await Send(ws, """{"jsonrpc":"2.0","id":"b","method":"run.heartbeat","params":{"runId":"x"}}""");
        var ids = new HashSet<string> { (await Receive(ws))["id"]!.GetValue<string>(), (await Receive(ws))["id"]!.GetValue<string>() };
        Assert.Equal(["a", "b"], ids.Order());
    }

    [Fact]
    public async Task A_heartbeat_is_answered_while_an_act_on_the_same_connection_is_still_running()
    {
        using var release = new ManualResetEventSlim();
        using var ws = Client(GoodToken);
        await ws.ConnectAsync(Url, default);
        var begin = await Call(ws, """{"jsonrpc":"2.0","id":1,"method":"run.begin","params":{"runId":"r","leaseMs":5000}}""");
        Assert.NotNull(begin["result"]);
        var w = new FakeNode("Window", "Main", "MainForm", 4242);
        w.Child("Button", "Slow", "btnSlow");
        // Not launched through the fake host: register the window's process as the run's directly.
        _host.Runs.Get("r").AddProcess(4242);
        _processes.Names[4242] = "ErpDemo.exe";
        _processes.Paths[4242] = AppPath;
        _desktop.Windows.Add(w);
        _desktop.Foreground = w;
        _desktop.OnPerform = _ => { release.Wait(TimeSpan.FromSeconds(20)); return null; };
        await Send(ws, """{"jsonrpc":"2.0","id":2,"method":"act","params":{"runId":"r","target":{"path":[{"automationId":"btnSlow"}]},"action":"click","timeoutMs":20000}}""");
        await Task.Delay(300);
        await Send(ws, """{"jsonrpc":"2.0","id":3,"method":"run.heartbeat","params":{"runId":"r"}}""");
        var first = await Receive(ws);
        Assert.Equal(3, first["id"]!.GetValue<int>());
        release.Set();
        var second = await Receive(ws);
        Assert.Equal(2, second["id"]!.GetValue<int>());
        Assert.NotNull(second["result"]);
        await Call(ws, """{"jsonrpc":"2.0","id":4,"method":"run.end","params":{"runId":"r"}}""");
    }

    [Fact]
    public async Task Environment_configuration_cannot_add_a_plain_http_endpoint()
    {
        var plainPort = 45000 + Random.Shared.Next(1000);
        Environment.SetEnvironmentVariable("Kestrel__Endpoints__Plain__Url", $"http://127.0.0.1:{plainPort}");
        Environment.SetEnvironmentVariable("ASPNETCORE_URLS", $"http://127.0.0.1:{plainPort + 1}");
        try
        {
            var policy = Path.Combine(_dir, "policy.json");
            var options = RunnerOptions.Parse(["--port", "0", "--bind", "127.0.0.1", "--data-dir", _dir, "--policy", policy],
                name => name == "RPA_RUNNER_TOKEN" ? GoodToken : null);
            await using var second = await RunnerHost.StartAsync(options, _desktop, new FakeProcessHost(), new NoKeyProtection(),
                TimeProvider.System, RunnerLog.Silent, "0.1.0-test");
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
            await Assert.ThrowsAnyAsync<Exception>(() => http.GetAsync($"http://127.0.0.1:{plainPort}/rpa/v1"));
            await Assert.ThrowsAnyAsync<Exception>(() => http.GetAsync($"http://127.0.0.1:{plainPort + 1}/rpa/v1"));
        }
        finally
        {
            Environment.SetEnvironmentVariable("Kestrel__Endpoints__Plain__Url", null);
            Environment.SetEnvironmentVariable("ASPNETCORE_URLS", null);
        }
    }

    [Fact]
    public async Task The_certificate_and_fingerprint_survive_a_restart()
    {
        var policy = Path.Combine(_dir, "policy.json");
        var options = RunnerOptions.Parse(["--port", "0", "--bind", "127.0.0.1", "--data-dir", _dir, "--policy", policy],
            name => name == "RPA_RUNNER_TOKEN" ? GoodToken : null);
        await using var second = await RunnerHost.StartAsync(options, _desktop, new FakeProcessHost(), new NoKeyProtection(),
            TimeProvider.System, RunnerLog.Silent, "0.1.0-test");
        Assert.Equal(_host.Fingerprint, second.Fingerprint);
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Combine(_dir, CertificateStore.FileName)));
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(Path.Combine(_dir, "exports")));
        }
    }

    [Fact]
    public async Task The_runner_does_not_start_with_a_helper_pattern_in_a_folder_others_than_administrators_can_change()
    {
        var dir = Directory.CreateTempSubdirectory("rpa-server-helper-").FullName;
        try
        {
            var pattern = Path.Combine(dir, "EdgeWebView", "Application", "*", "msedgewebview2.exe");
            var policy = Path.Combine(dir, "policy.json");
            File.WriteAllText(policy, $$"""{ "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{System.Text.Json.JsonSerializer.Serialize(pattern)}} }] }""");
            var options = RunnerOptions.Parse(["--port", "0", "--bind", "127.0.0.1", "--data-dir", dir, "--policy", policy],
                name => name == "RPA_RUNNER_TOKEN" ? GoodToken : null);
            var paths = new FakePathSecurity();
            paths.NonAdmin[Path.Combine(dir, "EdgeWebView", "Application")] = "BUILTIN\\Users can create files or folders in it";
            var e = await Assert.ThrowsAsync<Rpa.Runner.Core.Policy.RunnerPolicy.InvalidPolicyException>(() =>
                RunnerHost.StartAsync(options, _desktop, new FakeProcessHost(), new NoKeyProtection(), TimeProvider.System, RunnerLog.Silent, "0.1.0-test", paths));
            Assert.StartsWith($"{policy}: the helper process pattern \"{pattern}\" is refused because BUILTIN\\Users can create files or folders in it;", e.Message);

            // The same policy starts when only administrators can change the folder.
            paths.NonAdmin.Clear();
            await using var started = await RunnerHost.StartAsync(options, _desktop, new FakeProcessHost(), new NoKeyProtection(), TimeProvider.System, RunnerLog.Silent, "0.1.0-test", paths);
            Assert.Contains(Path.Combine(dir, "EdgeWebView", "Application"), paths.AskedNonAdmin);
        }
        finally
        {
            Directory.Delete(dir, true);
        }
    }

    private static async Task<JsonObject> Call(ClientWebSocket ws, string request)
    {
        await Send(ws, request);
        return await Receive(ws);
    }

    private static Task Send(ClientWebSocket ws, string text) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, true, default);

    private static async Task<JsonObject> Receive(ClientWebSocket ws)
    {
        var buf = new byte[1 << 20];
        var ms = new MemoryStream();
        WebSocketReceiveResult r;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        do
        {
            r = await ws.ReceiveAsync(buf, cts.Token);
            ms.Write(buf, 0, r.Count);
        } while (!r.EndOfMessage);
        return JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray()))!.AsObject();
    }
}

public class OptionsTests
{
    private static readonly string Token = new('k', 48);

    [Fact]
    public void Defaults_and_overrides()
    {
        var o = RunnerOptions.Parse([], n => n == "RPA_RUNNER_TOKEN" ? Token : null);
        Assert.Equal(8765, o.Port);
        Assert.Equal(IPAddress.Any, o.Bind);
        Assert.Equal(Path.Combine(o.DataDir, "policy.json"), o.PolicyPath);
        var env = new Dictionary<string, string> { ["RPA_RUNNER_TOKEN"] = Token, ["RPA_RUNNER_PORT"] = "9000", ["RPA_RUNNER_DATA_DIR"] = "/tmp/rpa-x" };
        var o2 = RunnerOptions.Parse(["--port", "9100"], n => env.GetValueOrDefault(n));
        Assert.Equal(9100, o2.Port);
        Assert.Equal(Path.GetFullPath("/tmp/rpa-x"), o2.DataDir);
    }

    [Fact]
    public void Reads_the_policy_path_from_RPA_RUNNER_POLICY_FILE()
    {
        var env = new Dictionary<string, string> { ["RPA_RUNNER_TOKEN"] = Token, ["RPA_RUNNER_POLICY_FILE"] = "/etc/rpa/policy.json", ["RPA_RUNNER_POLICY"] = "/other.json" };
        Assert.Equal(Path.GetFullPath("/etc/rpa/policy.json"), RunnerOptions.Parse([], n => env.GetValueOrDefault(n)).PolicyPath);
    }

    [Fact]
    public void Launched_apps_never_inherit_the_runners_settings()
    {
        Environment.SetEnvironmentVariable("RPA_RUNNER_TOKEN", Token);
        Environment.SetEnvironmentVariable("RPA_RUNNER_TOKEN_FILE", "/secret/token");
        try
        {
            var psi = Rpa.Runner.Core.Ui.SystemProcessHost.StartInfo("/opt/erp/ErpDemo.exe", ["--ui", "v2"]);
            Assert.DoesNotContain(psi.Environment.Keys, k => k.StartsWith("RPA_RUNNER_", StringComparison.OrdinalIgnoreCase));
            Assert.False(psi.UseShellExecute);
            Assert.Equal(["--ui", "v2"], psi.ArgumentList);
        }
        finally
        {
            Environment.SetEnvironmentVariable("RPA_RUNNER_TOKEN", null);
            Environment.SetEnvironmentVariable("RPA_RUNNER_TOKEN_FILE", null);
        }
    }

    [Fact]
    public void Reads_the_token_from_a_file()
    {
        var f = Path.GetTempFileName();
        File.WriteAllText(f, Token + "\n");
        Assert.Equal(Token, RunnerOptions.Parse(["--token-file", f], _ => null).Token);
        File.Delete(f);
    }

    [Theory]
    [InlineData("--token", "abcdefghijklmnopqrstuvwxyz")]
    [InlineData("--port", "99999")]
    [InlineData("--bind", "not-an-ip")]
    [InlineData("--frobnicate", "1")]
    public void Refuses_bad_options(string flag, string value)
    {
        var e = Assert.Throws<RunnerOptions.InvalidOptionsException>(() => RunnerOptions.Parse([flag, value], n => n == "RPA_RUNNER_TOKEN" ? Token : null));
        Assert.DoesNotContain("abcdefghijklmnopqrstuvwxyz", e.Message);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("short")]
    [InlineData("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk")]
    [InlineData("has a space in the middle of it, and is long enough")]
    public void Refuses_missing_short_or_odd_tokens(string? token)
    {
        var e = Assert.Throws<RunnerOptions.InvalidOptionsException>(() => RunnerOptions.Parse([], n => n == "RPA_RUNNER_TOKEN" ? token : null));
        if (token is not null) Assert.DoesNotContain(token, e.Message);
    }

    [Fact]
    public void Takes_a_token_of_32_characters_or_more_as_the_browser_gate_does()
    {
        Assert.Equal(32, RunnerOptions.MinTokenLength);
        Assert.Equal(new string('k', 32), RunnerOptions.Parse([], n => n == "RPA_RUNNER_TOKEN" ? new string('k', 32) : null).Token);
        var e = Assert.Throws<RunnerOptions.InvalidOptionsException>(() => RunnerOptions.Parse([], n => n == "RPA_RUNNER_TOKEN" ? new string('k', 31) : null));
        Assert.Equal("the token must be at least 32 characters", e.Message);
    }
}
