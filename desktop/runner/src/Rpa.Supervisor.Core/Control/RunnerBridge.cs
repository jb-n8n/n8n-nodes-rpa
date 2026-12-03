using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace Rpa.Supervisor.Core.Control;

/// <summary>Opens the WebSocket to the runner on this machine.</summary>
public interface IRunnerDialer
{
    Task<WebSocket> ConnectAsync(CancellationToken ct);
}

/// <summary>
/// Connects to the runner at wss://127.0.0.1:&lt;port&gt;/rpa/v1 with its bearer token (read at each attempt, from the
/// file only SYSTEM, Administrators and the bot user can read; it goes into the Authorization header only, and only in
/// the form the installer makes it: 48 of A-Z a-z 0-9 - _, IsRunnerToken; anything else and no attempt is made). The runner's
/// certificate is pinned: the TLS handshake succeeds only when the SHA-256 of the certificate presented is the
/// fingerprint the runner wrote at its start (read at each attempt, so a restarted runner's is taken), compared in
/// constant time. Without a fingerprint, or with another certificate, nothing is sent: the upgrade request, and with it
/// the token, goes out only after the handshake. The runner starts in the bot user's session after the sign-in, so it
/// tries again every 250 ms until ready has passed.
/// </summary>
public sealed class RunnerDialer : IRunnerDialer
{
    public const string RunnerPath = "/rpa/v1";
    /// <summary>The length of the runner's token as the installer makes it (New-RpaSecret -Length 48).</summary>
    public const int RunnerTokenLength = 48;
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(250);

    private readonly int _port;
    private readonly Func<string?> _token;
    private readonly Func<string?> _fingerprint;
    private readonly TimeProvider _time;
    private readonly TimeSpan _ready;
    private readonly HttpMessageInvoker _invoker;
    // One attempt at a time: the handshake's check reads the pin of the attempt under way.
    private readonly SemaphoreSlim _attempt = new(1, 1);
    private byte[]? _pin;
    private bool _refused;

    /// <param name="fingerprint">The runner's certificate fingerprint as it writes it (SHA-256, hex, colons allowed), or
    /// null when there is none to trust.</param>
    /// <param name="token">The runner's token as the file holds it, or null when it could not be read.</param>
    public RunnerDialer(int port, Func<string?> token, Func<string?> fingerprint, TimeProvider time, TimeSpan ready)
    {
        _port = port;
        _token = token;
        _fingerprint = fingerprint;
        _time = time;
        _ready = ready;
        _invoker = new HttpMessageInvoker(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            UseProxy = false,
            ConnectTimeout = TimeSpan.FromSeconds(5),
            // Every attempt makes its own connection and handshake, checked against that attempt's pin.
            PooledConnectionLifetime = TimeSpan.Zero,
            SslOptions = new SslClientAuthenticationOptions
            {
                EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
                // The runner's self-signed certificate, pinned; its chain and name do not matter.
                RemoteCertificateValidationCallback = (_, certificate, _, _) => Pinned(certificate),
            },
        });
    }

    public Uri Url => new($"wss://127.0.0.1:{_port}{RunnerPath}");

    public async Task<WebSocket> ConnectAsync(CancellationToken ct)
    {
        var started = _time.GetTimestamp();
        await _attempt.WaitAsync(ct);
        try
        {
            while (true)
            {
                string why;
                _pin = Pin(_fingerprint());
                _refused = false;
                var token = _token()?.Trim();
                if (token is null || !IsRunnerToken(token))
                {
                    why = "the runner's token could not be read";
                }
                else if (_pin is null)
                {
                    why = "no fingerprint of the runner's certificate could be read";
                }
                else
                {
                    var socket = new ClientWebSocket();
                    socket.Options.SetRequestHeader("Authorization", $"Bearer {token}");
                    try
                    {
                        await socket.ConnectAsync(Url, _invoker, ct);
                        return socket;
                    }
                    catch (Exception e) when (e is WebSocketException or HttpRequestException && !ct.IsCancellationRequested)
                    {
                        socket.Dispose();
                        why = _refused
                            ? "the certificate it presented is not the one the runner wrote at its start"
                            : $"it did not take the connection ({e.GetType().Name})";
                    }
                    catch
                    {
                        socket.Dispose();
                        throw;
                    }
                }
                if (_time.GetElapsedTime(started) >= _ready)
                    throw new IOException($"The runner did not answer on 127.0.0.1:{_port} within {_ready.TotalSeconds:0} s: {why}.");
                await Task.Delay(Poll, _time, ct);
            }
        }
        finally
        {
            _pin = null;
            _attempt.Release();
        }
    }

    private bool Pinned(X509Certificate? certificate)
    {
        var pin = _pin;
        var matches = pin is not null && certificate is not null
            && CryptographicOperations.FixedTimeEquals(SHA256.HashData(certificate.GetRawCertData()), pin);
        if (!matches) _refused = true;
        return matches;
    }

    /// <summary>Whether token has the form the installer gives the runner's token: RunnerTokenLength characters of
    /// A-Z a-z 0-9 - _ (no white space, control character or anything else that could change the header).</summary>
    public static bool IsRunnerToken(string token) =>
        token.Length == RunnerTokenLength && token.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');

    // The fingerprint's 32 bytes, or null when it is not a SHA-256 in hex.
    private static byte[]? Pin(string? text)
    {
        var hex = text?.Trim().Replace(":", "", StringComparison.Ordinal);
        if (hex is not { Length: 64 } || !hex.All(char.IsAsciiHexDigit)) return null;
        return Convert.FromHexString(hex);
    }
}

/// <summary>
/// Relays a data channel and the runner's WebSocket to each other: every message unchanged, text or binary, frame by
/// frame as it arrives (a large answer streams, nothing holds a whole message), reading from one side only as fast as
/// the other takes it. The worker's hello and everything after it go to the runner as they came. When either side closes
/// or breaks, the other is closed with 1001 and the relay ends.
/// </summary>
public static class RunnerBridge
{
    internal const int ChunkBytes = 64 * 1024;
    private static readonly TimeSpan CloseLimit = TimeSpan.FromSeconds(5);

    public static async Task RelayAsync(WebSocket channel, WebSocket runner, CancellationToken ct)
    {
        using var end = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var toRunner = PumpAsync(channel, runner, end.Token);
        var toChannel = PumpAsync(runner, channel, end.Token);
        var first = await Task.WhenAny(toRunner, toChannel);
        await CloseAsync(first == toRunner ? runner : channel);
        await CloseAsync(first == toRunner ? channel : runner);
        end.Cancel();
        try
        {
            await Task.WhenAll(toRunner, toChannel);
        }
        catch (Exception e) when (e is OperationCanceledException or WebSocketException or IOException or ObjectDisposedException)
        {
            // The relay is over either way.
        }
        ct.ThrowIfCancellationRequested();
    }

    private static async Task PumpAsync(WebSocket from, WebSocket to, CancellationToken ct)
    {
        var buffer = new byte[ChunkBytes];
        while (true)
        {
            var received = await from.ReceiveAsync(buffer.AsMemory(), ct);
            if (received.MessageType == WebSocketMessageType.Close) return;
            await to.SendAsync(buffer.AsMemory(0, received.Count), received.MessageType, received.EndOfMessage, ct);
        }
    }

    private static async Task CloseAsync(WebSocket socket)
    {
        if (socket.State is not (WebSocketState.Open or WebSocketState.CloseReceived)) return;
        using var limit = new CancellationTokenSource(CloseLimit);
        try
        {
            await socket.CloseOutputAsync(WebSocketCloseStatus.EndpointUnavailable, null, limit.Token);
        }
        catch (Exception e) when (e is OperationCanceledException or WebSocketException or IOException or ObjectDisposedException)
        {
            // Gone already.
        }
    }
}
