using System.Buffers;
using System.Net;
using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Threading.Channels;

namespace Rpa.Supervisor.Core.Control;

/// <summary>Opens the WebSocket to the runner on this machine.</summary>
public interface IRunnerDialer
{
    /// <summary>Connects, trying again until ready has passed (at least one attempt is made); then throws
    /// RunnerUnavailableException, whose message says why in words an administrator can act on and never holds the
    /// runner's token.</summary>
    Task<WebSocket> ConnectAsync(TimeSpan ready, CancellationToken ct);
}

/// <summary>The runner was not reached within the time given; the message says why, without the runner's token.</summary>
public sealed class RunnerUnavailableException(string message) : IOException(message);

/// <summary>
/// Connects to the runner at wss://127.0.0.1:&lt;port&gt;/rpa/v1 with its bearer token (read at each attempt, from the
/// file only SYSTEM, Administrators and the bot user can read; it goes into the Authorization header only, and only in
/// the form the installer makes it: 48 of A-Z a-z 0-9 - _, IsRunnerToken; anything else and no attempt is made). The runner's
/// certificate is pinned: the TLS handshake succeeds only when the SHA-256 of the certificate presented is the
/// fingerprint the runner wrote at its start (read at each attempt, so a restarted runner's is taken), compared in
/// constant time. Without a fingerprint, or with another certificate, nothing is sent: the upgrade request, and with it
/// the token, goes out only after the handshake. The runner starts in the bot user's session after the sign-in, so it
/// tries again every 250 ms until the time it is given has passed, and then says why the last attempt failed: no token,
/// no fingerprint, another certificate, the runner's answer (its HTTP status: 401 is a token it does not take), or the
/// operating system's error (ControlConnector.Explain: the runner not listening yet, for example).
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
    private readonly HttpMessageInvoker _invoker;
    // One attempt at a time: the handshake's check reads the pin of the attempt under way.
    private readonly SemaphoreSlim _attempt = new(1, 1);
    private byte[]? _pin;
    private bool _refused;

    /// <param name="fingerprint">The runner's certificate fingerprint as it writes it (SHA-256, hex, colons allowed), or
    /// null when there is none to trust.</param>
    /// <param name="token">The runner's token as the file holds it, or null when it could not be read.</param>
    public RunnerDialer(int port, Func<string?> token, Func<string?> fingerprint, TimeProvider time)
    {
        _port = port;
        _token = token;
        _fingerprint = fingerprint;
        _time = time;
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

    public async Task<WebSocket> ConnectAsync(TimeSpan ready, CancellationToken ct)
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
                    // The runner's status when it answers the upgrade with something else.
                    socket.Options.CollectHttpResponseDetails = true;
                    try
                    {
                        await socket.ConnectAsync(Url, _invoker, ct);
                        return socket;
                    }
                    catch (Exception e) when (e is WebSocketException or HttpRequestException && !ct.IsCancellationRequested)
                    {
                        var status = socket.HttpStatusCode;
                        socket.Dispose();
                        why = _refused ? "the certificate it presented is not the one the runner wrote at its start"
                            : status == HttpStatusCode.Unauthorized ? "it refused the token of its token file (HTTP 401)"
                            : status != 0 && status != HttpStatusCode.SwitchingProtocols ? $"it answered HTTP {(int)status} instead of taking the connection"
                            : $"it could not be reached: {ControlConnector.Explain(e)}";
                    }
                    catch
                    {
                        socket.Dispose();
                        throw;
                    }
                }
                if (_time.GetElapsedTime(started) >= ready)
                    throw new RunnerUnavailableException($"The runner did not answer on 127.0.0.1:{_port} within {ready.TotalSeconds:0} s: {why}.");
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
/// frame as it arrives (a large answer streams, nothing holds a whole message). The data channel is read by its
/// ReadAhead, at most ReadAheadChunks ahead of what the runner took; the runner is read only as fast as the data channel
/// takes it. The worker's hello and everything after it go to the runner as they came. When either side closes or
/// breaks, the other is closed with 1001 and the relay ends. What passes is shown to a RunWatch, which changes nothing.
/// </summary>
public static class RunnerBridge
{
    internal const int ChunkBytes = 64 * 1024;
    /// <summary>Chunks a ReadAhead holds that the runner has not taken yet.</summary>
    internal const int ReadAheadChunks = 2;
    private static readonly TimeSpan CloseLimit = TimeSpan.FromSeconds(5);

    internal static async Task RelayAsync(ReadAhead fromChannel, WebSocket channel, WebSocket runner, RunWatch watch, CancellationToken ct)
    {
        using var end = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var toRunner = ToRunnerAsync(fromChannel, runner, watch, end.Token);
        var toChannel = ToChannelAsync(runner, channel, watch, end.Token);
        var first = await Task.WhenAny(toRunner, toChannel);
        await CloseAsync(first == toRunner ? runner : channel);
        await CloseAsync(first == toRunner ? channel : runner);
        end.Cancel();
        try
        {
            await Task.WhenAll(toRunner, toChannel);
        }
        catch (Exception e) when (e is OperationCanceledException or WebSocketException or IOException or ObjectDisposedException or ChannelClosedException)
        {
            // The relay is over either way.
        }
        ct.ThrowIfCancellationRequested();
    }

    private static async Task ToRunnerAsync(ReadAhead from, WebSocket to, RunWatch watch, CancellationToken ct)
    {
        await foreach (var chunk in from.Chunks.ReadAllAsync(ct))
        {
            try
            {
                watch.ToRunner(chunk.Data.Span, chunk.Type, chunk.EndOfMessage);
                await to.SendAsync(chunk.Data, chunk.Type, chunk.EndOfMessage, ct);
            }
            finally
            {
                chunk.Return();
            }
        }
    }

    private static async Task ToChannelAsync(WebSocket from, WebSocket to, RunWatch watch, CancellationToken ct)
    {
        var buffer = new byte[ChunkBytes];
        while (true)
        {
            var received = await from.ReceiveAsync(buffer.AsMemory(), ct);
            if (received.MessageType == WebSocketMessageType.Close) return;
            watch.FromRunner(buffer.AsSpan(0, received.Count), received.MessageType, received.EndOfMessage);
            await to.SendAsync(buffer.AsMemory(0, received.Count), received.MessageType, received.EndOfMessage, ct);
        }
    }

    /// <summary>Closes socket with 1001 when it is open or the peer's close came, waiting at most CloseLimit; a socket
    /// that is gone already is left as it is.</summary>
    internal static async Task CloseAsync(WebSocket socket)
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

/// <summary>Part of a message read from a data channel, in a buffer of ArrayPool.Shared that Return gives back.</summary>
internal readonly record struct ReadChunk(byte[] Buffer, int Count, WebSocketMessageType Type, bool EndOfMessage)
{
    public ReadOnlyMemory<byte> Data => Buffer.AsMemory(0, Count);

    public void Return() => ArrayPool<byte>.Shared.Return(Buffer);
}

/// <summary>
/// Reads a data channel from the moment it opens, ChunkBytes at a time and at most ReadAheadChunks ahead of the relay
/// (Chunks): so the end of the worker's side (its close, a break, or ct) is seen while the bot user is still being signed
/// in or the runner dialled (Gone), and what the worker sent meanwhile (its hello) waits, in order, for the runner. It is
/// the socket's only reader. Chunks completes at the peer's close, and with the error when the socket breaks. Dispose
/// stops the reading.
/// </summary>
internal sealed class ReadAhead : IDisposable
{
    private readonly Channel<ReadChunk> _chunks = Channel.CreateBounded<ReadChunk>(
        new BoundedChannelOptions(RunnerBridge.ReadAheadChunks) { SingleReader = true, SingleWriter = true });
    private readonly TaskCompletionSource _gone = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource _stop;

    public ReadAhead(WebSocket socket, CancellationToken ct)
    {
        _stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
        _ = ReadAsync(socket, _stop.Token);
    }

    public ChannelReader<ReadChunk> Chunks => _chunks.Reader;

    /// <summary>Completes when the reading ended: the peer closed, the socket broke, or it was stopped.</summary>
    public Task Gone => _gone.Task;

    private async Task ReadAsync(WebSocket socket, CancellationToken ct)
    {
        Exception? failure = null;
        try
        {
            while (true)
            {
                var buffer = ArrayPool<byte>.Shared.Rent(RunnerBridge.ChunkBytes);
                ValueWebSocketReceiveResult received;
                try
                {
                    received = await socket.ReceiveAsync(buffer.AsMemory(0, RunnerBridge.ChunkBytes), ct);
                }
                catch
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    throw;
                }
                if (received.MessageType == WebSocketMessageType.Close)
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                    break;
                }
                await _chunks.Writer.WriteAsync(new ReadChunk(buffer, received.Count, received.MessageType, received.EndOfMessage), ct);
            }
        }
        catch (Exception e)
        {
            failure = e;
        }
        _chunks.Writer.TryComplete(failure);
        _gone.TrySetResult();
    }

    public void Dispose()
    {
        _stop.Cancel();
        _stop.Dispose();
    }
}
