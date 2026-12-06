using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Rpa.Runner.Scenario;

/// <summary>A JSON-RPC error returned by the runner.</summary>
public sealed class RunnerError(int code, string message) : Exception($"{code}: {message}")
{
    public int Code { get; } = code;
    public string RunnerMessage { get; } = message;
}

/// <summary>
/// A minimal client as n8n would be: pins the runner's certificate by SHA-256 fingerprint (TLS fails before the token
/// is sent if it does not match), sends the bearer token on the upgrade, one request per message.
/// </summary>
public sealed class RpcClient : IAsyncDisposable
{
    private readonly ClientWebSocket _ws;
    private int _id;

    private RpcClient(ClientWebSocket ws) => _ws = ws;

    /// <summary>Through RPA Control: the machine its ready named.</summary>
    public string? Machine { get; private set; }

    public static async Task<RpcClient> ConnectAsync(Uri url, string token, string fingerprint)
    {
        var ws = Create(token, fingerprint);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await ws.ConnectAsync(url, cts.Token);
        return new RpcClient(ws);
    }

    /// <summary>Tries to connect and returns the HTTP status of the refused upgrade.</summary>
    public static async Task<HttpStatusCode> RefusedStatusAsync(Uri url, string? token, string fingerprint)
    {
        using var ws = Create(token, fingerprint);
        try
        {
            await ws.ConnectAsync(url, CancellationToken.None);
            return HttpStatusCode.SwitchingProtocols;
        }
        catch (WebSocketException)
        {
            return ws.HttpStatusCode;
        }
    }

    private static ClientWebSocket Create(string? token, string fingerprint)
    {
        var ws = new ClientWebSocket();
        ws.Options.CollectHttpResponseDetails = true;
        if (token is not null) ws.Options.SetRequestHeader("Authorization", $"Bearer {token}");
        ws.Options.RemoteCertificateValidationCallback = (_, cert, _, _) =>
            cert is not null && string.Equals(Fingerprint(cert.GetRawCertData()), fingerprint, StringComparison.OrdinalIgnoreCase);
        return ws;
    }

    /// <summary>
    /// Connects as an n8n worker does through RPA Control: the worker leg (GET /v1/connect?pool=…) with the client key
    /// as a bearer and the run metadata, RPA Control's certificate checked against this machine's trust store (which
    /// holds the test CA). After RPA Control's one ready message, the connection is the pass-through to the runner of
    /// the machine it chose.
    /// </summary>
    public static async Task<RpcClient> ConnectThroughControlAsync(Uri control, string clientKey, string pool)
    {
        var ws = CreateForControl(clientKey);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(150));
        await ws.ConnectAsync(ConnectUrl(control, pool), cts.Token);
        var client = new RpcClient(ws);
        var ready = await client.ReceiveAsync(cts.Token);
        if (ready["type"]?.GetValue<string>() != "ready") throw new InvalidOperationException("RPA Control's first message is not ready");
        client.Machine = ready["machine"]?.GetValue<string>();
        Console.WriteLine($"    RPA Control: ready, machine {ready["machine"]}, channel {ready["channel"]}");
        return client;
    }

    /// <summary>Tries the worker leg with this key (none: no Authorization) and returns the HTTP status of the refusal.</summary>
    public static async Task<HttpStatusCode> RefusedThroughControlAsync(Uri control, string? clientKey, string pool)
    {
        using var ws = CreateForControl(clientKey);
        try
        {
            await ws.ConnectAsync(ConnectUrl(control, pool), CancellationToken.None);
            return HttpStatusCode.SwitchingProtocols;
        }
        catch (WebSocketException)
        {
            return ws.HttpStatusCode;
        }
    }

    private static Uri ConnectUrl(Uri control, string pool) =>
        new UriBuilder(control) { Scheme = "wss", Port = control.Port, Path = "/v1/connect", Query = $"pool={pool}&waitMs=120000" }.Uri;

    // The run metadata a worker declares (X-RPA-Run): JSON in base64url without padding.
    private static readonly string RunMetadata = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(new
    {
        workflowId = "rpa-scenario",
        executionId = "1",
        mode = "run",
        bot = "ERP Demo scenario",
        hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("ERP Demo scenario"))).ToLowerInvariant(),
    })).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static ClientWebSocket CreateForControl(string? clientKey)
    {
        var ws = new ClientWebSocket();
        ws.Options.CollectHttpResponseDetails = true;
        if (clientKey is not null) ws.Options.SetRequestHeader("Authorization", $"Bearer {clientKey}");
        ws.Options.SetRequestHeader("X-RPA-Run", RunMetadata);
        return ws;
    }

    public static string Fingerprint(byte[] der) => string.Join(':', SHA256.HashData(der).Select(b => b.ToString("X2")));

    public async Task<JsonNode> CallAsync(string method, object? @params = null, int timeoutSeconds = 120)
    {
        var id = Interlocked.Increment(ref _id);
        var req = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["method"] = method, ["params"] = @params is null ? new JsonObject() : JsonSerializer.SerializeToNode(@params) };
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSeconds));
        await _ws.SendAsync(Encoding.UTF8.GetBytes(req.ToJsonString()), WebSocketMessageType.Text, true, cts.Token);
        while (true)
        {
            var resp = await ReceiveAsync(cts.Token);
            if (resp["id"]?.GetValue<int>() != id) continue;
            if (resp["error"] is JsonObject err)
                throw new RunnerError(err["code"]!.GetValue<int>(), err["message"]!.GetValue<string>());
            return resp["result"]!;
        }
    }

    private async Task<JsonObject> ReceiveAsync(CancellationToken ct)
    {
        var buf = new byte[64 * 1024];
        using var ms = new MemoryStream();
        WebSocketReceiveResult r;
        do
        {
            r = await _ws.ReceiveAsync(buf, ct);
            if (r.MessageType == WebSocketMessageType.Close) throw new InvalidOperationException("the runner closed the connection");
            ms.Write(buf, 0, r.Count);
        } while (!r.EndOfMessage);
        return JsonNode.Parse(Encoding.UTF8.GetString(ms.ToArray()))!.AsObject();
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            if (_ws.State == WebSocketState.Open)
                await _ws.CloseAsync(WebSocketCloseStatus.NormalClosure, null, new CancellationTokenSource(TimeSpan.FromSeconds(5)).Token);
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException) { }
        _ws.Dispose();
    }
}
