using System.Net.Security;
using System.Net.WebSockets;
using System.Security.Authentication;

namespace Rpa.Supervisor.Core.Control;

/// <summary>Opens the WebSocket to the runner on this machine.</summary>
public interface IRunnerDialer
{
    Task<WebSocket> ConnectAsync(CancellationToken ct);
}

/// <summary>
/// Connects to the runner at wss://127.0.0.1:&lt;port&gt;/rpa/v1 with its bearer token (read when it connects, from the
/// file only SYSTEM, Administrators and the bot user can read; it goes into the Authorization header only). The runner
/// starts in the bot user's session after the sign-in, so it tries again every 250 ms until ready has passed.
/// </summary>
/// <param name="handler">The HTTP handler; by default one for the runner on this machine (TLS 1.2 or 1.3; the runner's
/// own certificate is taken, as it is on 127.0.0.1).</param>
public sealed class RunnerDialer(int port, Func<string> token, TimeProvider time, TimeSpan ready, HttpMessageHandler? handler = null) : IRunnerDialer
{
    public const string RunnerPath = "/rpa/v1";
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(250);

    private readonly HttpMessageInvoker _invoker = new(handler ?? LoopbackHandler(), disposeHandler: handler is null);

    public Uri Url => new($"wss://127.0.0.1:{port}{RunnerPath}");

    public async Task<WebSocket> ConnectAsync(CancellationToken ct)
    {
        var started = time.GetTimestamp();
        while (true)
        {
            var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Authorization", $"Bearer {token()}");
            try
            {
                await socket.ConnectAsync(Url, _invoker, ct);
                return socket;
            }
            catch (Exception e) when (e is WebSocketException or HttpRequestException && !ct.IsCancellationRequested)
            {
                socket.Dispose();
                if (time.GetElapsedTime(started) >= ready)
                    throw new IOException($"The runner did not answer on 127.0.0.1:{port} within {ready.TotalSeconds:0} s ({e.GetType().Name}).");
            }
            catch
            {
                socket.Dispose();
                throw;
            }
            await Task.Delay(Poll, time, ct);
        }
    }

    private static SocketsHttpHandler LoopbackHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        ConnectTimeout = TimeSpan.FromSeconds(5),
        SslOptions = new SslClientAuthenticationOptions
        {
            EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13,
            // The runner's self-signed certificate on 127.0.0.1.
            RemoteCertificateValidationCallback = static (_, _, _, _) => true,
        },
    };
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
