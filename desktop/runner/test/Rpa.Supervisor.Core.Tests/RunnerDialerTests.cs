using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The dialer to the runner on this machine (RunnerDialer): the runner's certificate is pinned to the
/// fingerprint the runner wrote, so a listener with any other certificate, or any listener when there is no fingerprint,
/// gets no request and never the runner's token. The runner is a TLS listener on 127.0.0.1 that records every request
/// it reads.</summary>
public sealed class RunnerDialerTests : IAsyncLifetime
{
    // Allowlisted for the secret scan: not a secret.
    private const string RunnerToken = "sample_runner-token-not-a-secret-01";

    private readonly List<IAsyncDisposable> _owned = [];

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        foreach (var owned in _owned) await owned.DisposeAsync();
    }

    private TlsRunner Runner(X509Certificate2 certificate, bool refuse = false)
    {
        var runner = new TlsRunner(certificate, refuse);
        _owned.Add(runner);
        return runner;
    }

    private static X509Certificate2 SelfSigned(string name)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var request = new CertificateRequest($"CN={name}", key, HashAlgorithmName.SHA256);
        using var made = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
        // Imported from a PFX, so SChannel on Windows can use the key as well.
        return new X509Certificate2(made.Export(X509ContentType.Pfx));
    }

    // As the runner writes it: uppercase hex, colon-separated.
    private static string Fingerprint(X509Certificate2 certificate) =>
        string.Join(':', SHA256.HashData(certificate.RawData).Select(b => b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture)));

    private static RunnerDialer Dialer(int port, Func<string?> fingerprint, TimeSpan ready) =>
        new(port, () => RunnerToken, fingerprint, TimeProvider.System, ready);

    [Fact]
    public async Task A_listener_with_another_certificate_gets_no_request_and_no_token()
    {
        var runner = Runner(SelfSigned("someone else"));
        var written = Fingerprint(SelfSigned("RPA Runner"));

        var e = await Assert.ThrowsAsync<IOException>(() => Dialer(runner.Port, () => written, TimeSpan.Zero).ConnectAsync(CancellationToken.None));

        await runner.Settled();
        Assert.True(runner.Connections >= 1, "the dialer did not even connect");
        Assert.Empty(runner.Requests);
        Assert.Contains("the certificate it presented is not the one the runner wrote", e.Message);
        var leaked = e.Message.Contains(RunnerToken, StringComparison.Ordinal) || e.Message.Contains(written, StringComparison.Ordinal)
            || e.Message.Contains(Fingerprint(runner.Certificate), StringComparison.Ordinal);
        Assert.False(leaked, "the message holds the token or a fingerprint");
    }

    [Fact]
    public async Task The_runner_with_the_certificate_it_wrote_gets_the_token_and_the_connection()
    {
        var runner = Runner(SelfSigned("RPA Runner"));

        using var socket = await Dialer(runner.Port, () => Fingerprint(runner.Certificate), TimeSpan.Zero).ConnectAsync(CancellationToken.None);

        Assert.Equal(WebSocketState.Open, socket.State);
        var request = Assert.Single(runner.Requests);
        Assert.Equal("GET /rpa/v1 HTTP/1.1", request.Line);
        Assert.Equal($"Bearer {RunnerToken}", request.Authorization);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not a fingerprint")]
    [InlineData("AB:CD")]
    public async Task Without_a_fingerprint_the_dialer_does_not_even_connect(string? written)
    {
        var runner = Runner(SelfSigned("RPA Runner"));

        var e = await Assert.ThrowsAsync<IOException>(() => Dialer(runner.Port, () => written, TimeSpan.Zero).ConnectAsync(CancellationToken.None));

        await runner.Settled();
        Assert.Equal(0, runner.Connections);
        Assert.Empty(runner.Requests);
        Assert.Contains("no fingerprint of the runner's certificate could be read", e.Message);
    }

    [Fact]
    public async Task A_restarted_runners_new_fingerprint_is_read_at_the_next_attempt()
    {
        var runner = Runner(SelfSigned("RPA Runner after its restart"));
        var before = Fingerprint(SelfSigned("RPA Runner before its restart"));
        var reads = 0;

        using var socket = await Dialer(runner.Port, () => Interlocked.Increment(ref reads) == 1 ? before : Fingerprint(runner.Certificate), TimeSpan.FromSeconds(5))
            .ConnectAsync(CancellationToken.None).WaitAsync(Patience.Limit);

        Assert.Equal(WebSocketState.Open, socket.State);
        Assert.True(reads >= 2, $"the fingerprint was read {reads} time(s)");
        Assert.True(runner.Connections >= 2, "the first attempt did not reach the listener");
        Assert.Single(runner.Requests);
    }

    [Fact]
    public async Task A_runner_that_refuses_is_tried_until_ready_and_the_message_names_no_token()
    {
        var runner = Runner(SelfSigned("RPA Runner"), refuse: true);

        var e = await Assert.ThrowsAsync<IOException>(() =>
            Dialer(runner.Port, () => Fingerprint(runner.Certificate), TimeSpan.FromSeconds(2)).ConnectAsync(CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.True(runner.Requests.Count >= 2, $"{runner.Requests.Count} request(s)");
        Assert.All(runner.Requests, r => Assert.Equal($"Bearer {RunnerToken}", r.Authorization));
        Assert.StartsWith($"The runner did not answer on 127.0.0.1:{runner.Port} within 2 s", e.Message);
        var leaked = e.Message.Contains(RunnerToken, StringComparison.Ordinal);
        Assert.False(leaked, "the message holds the runner's token");
    }

    /// <summary>A runner on 127.0.0.1 with its own certificate: counts the connections it accepts, records the request
    /// line and Authorization header of every request it reads after the TLS handshake, and answers it with the
    /// WebSocket upgrade (or 401 when it refuses).</summary>
    private sealed class TlsRunner : IAsyncDisposable
    {
        private const string WebSocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly ConcurrentBag<Task> _serving = [];
        private readonly bool _refuse;
        private readonly Task _accepting;
        private int _connections;

        public TlsRunner(X509Certificate2 certificate, bool refuse)
        {
            Certificate = certificate;
            _refuse = refuse;
            _listener.Start();
            _accepting = AcceptAsync();
        }

        public X509Certificate2 Certificate { get; }
        public ConcurrentQueue<(string Line, string? Authorization)> Requests { get; } = new();
        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;
        public int Connections => Volatile.Read(ref _connections);

        /// <summary>Waits until every connection accepted so far has been served to its end.</summary>
        public async Task Settled()
        {
            await Task.Delay(100);
            await Task.WhenAll(_serving.ToArray()).WaitAsync(Patience.Limit);
        }

        private async Task AcceptAsync()
        {
            while (true)
            {
                TcpClient client;
                try
                {
                    client = await _listener.AcceptTcpClientAsync(_stop.Token);
                }
                catch (Exception e) when (e is OperationCanceledException or ObjectDisposedException or SocketException)
                {
                    return;
                }
                Interlocked.Increment(ref _connections);
                _serving.Add(ServeAsync(client));
            }
        }

        private async Task ServeAsync(TcpClient client)
        {
            using (client)
            {
                try
                {
                    await using var tls = new SslStream(client.GetStream());
                    await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions
                    {
                        ServerCertificate = Certificate,
                        EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
                    }, _stop.Token);
                    var head = await ReadHeadAsync(tls);
                    var lines = head.Split("\r\n");
                    string? Header(string name) => lines.Skip(1)
                        .Where(l => l.StartsWith(name + ":", StringComparison.OrdinalIgnoreCase))
                        .Select(l => l[(name.Length + 1)..].Trim()).FirstOrDefault();
                    Requests.Enqueue((lines[0], Header("Authorization")));
                    if (_refuse)
                    {
                        await tls.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"), _stop.Token);
                        return;
                    }
                    var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(Header("Sec-WebSocket-Key") + WebSocketGuid)));
                    await tls.WriteAsync(Encoding.ASCII.GetBytes(
                        $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"), _stop.Token);
                    using var socket = WebSocket.CreateFromStream(tls, isServer: true, subProtocol: null, keepAliveInterval: Timeout.InfiniteTimeSpan);
                    var buffer = new byte[1024];
                    while ((await socket.ReceiveAsync(buffer, _stop.Token)).MessageType != WebSocketMessageType.Close)
                    {
                    }
                }
                catch (Exception e) when (e is IOException or AuthenticationException or OperationCanceledException or WebSocketException or ObjectDisposedException)
                {
                    // The dialer refused the handshake, or the test ended.
                }
            }
        }

        // The request line and headers, up to the empty line.
        private static async Task<string> ReadHeadAsync(Stream stream)
        {
            var head = new List<byte>();
            var one = new byte[1];
            while (head.Count < 16 * 1024)
            {
                if (await stream.ReadAsync(one) == 0) throw new IOException("the request ended early");
                head.Add(one[0]);
                if (head.Count >= 4 && head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n')
                    return Encoding.ASCII.GetString(head.ToArray(), 0, head.Count - 4);
            }
            throw new IOException("the request head is too long");
        }

        public async ValueTask DisposeAsync()
        {
            _stop.Cancel();
            _listener.Stop();
            await _accepting;
            try
            {
                await Task.WhenAll(_serving.ToArray()).WaitAsync(Patience.Limit);
            }
            catch (TimeoutException)
            {
            }
            Certificate.Dispose();
        }
    }
}
