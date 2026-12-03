using System.Net.WebSockets;

namespace Rpa.Supervisor.Core.Control;

/// <summary>The bot user's session as a run needs it: held while a data channel is served (so it is not signed out
/// under the run), and made ready (signed in) on demand. SessionManager in unattended mode; NoRunSession when someone
/// else signs the user in.</summary>
public interface IRunSession
{
    IDisposable Hold();

    /// <summary>Returns when the session is ready for the runner, or throws (SessionException).</summary>
    Task EnsureAsync(CancellationToken ct);
}

/// <summary>A session that is always ready: the bot user is signed in by Windows or by a person.</summary>
public sealed class NoRunSession : IRunSession
{
    public IDisposable Hold() => new Nothing();

    public Task EnsureAsync(CancellationToken ct) => Task.CompletedTask;

    private sealed class Nothing : IDisposable
    {
        public void Dispose()
        {
        }
    }
}

/// <summary>Opens the WebSocket of a data channel to RPA Control.</summary>
public interface IDataChannelDialer
{
    Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct);
}

/// <summary>Opens a data channel to RPA Control (GET /v1/data/&lt;channel id&gt;, upgraded) with the open's
/// Authorization header, through a handler like the machine leg's (ControlWebSocketFactory.DefaultHandler: no redirect,
/// TLS checked against the Windows trust store).</summary>
public sealed class ControlDataChannelDialer(HttpMessageHandler handler) : IDataChannelDialer
{
    private readonly HttpMessageInvoker _invoker = new(handler, disposeHandler: false);

    public async Task<WebSocket> ConnectAsync(DataChannelRequest request, CancellationToken ct)
    {
        var url = new UriBuilder(request.Url) { Scheme = request.Url.Scheme is "https" or "wss" ? "wss" : "ws", Port = request.Url.Port }.Uri;
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Authorization", request.Authorization);
        socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
        try
        {
            await socket.ConnectAsync(url, _invoker, ct);
            return socket;
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }
}

/// <summary>
/// Serves the data channels the connector accepts (docs/reference/rpa-control-protocol.md, Data channel): for an open
/// from the RPA Control that welcomed the machine, it holds the bot user's session, opens the data channel to RPA
/// Control (within OpenLimit of the open, RPA Control's 10 seconds), and only then signs the bot user in (nothing signs in
/// before such an open), connects to the runner (RunnerDialer, with the runner's token) and relays every message
/// between the two (RunnerBridge) until either side closes. The run ends with its data channel, and the data channel
/// closes when the machine leg closes (the connector cancels ct).
/// </summary>
public sealed class DataChannels(IDataChannelDialer control, IRunSession session, IRunnerDialer runner, ISupervisorLog log) : IDataChannels
{
    /// <summary>RPA Control accepts a data channel within 10 seconds of its open.</summary>
    internal static readonly TimeSpan OpenLimit = TimeSpan.FromSeconds(10);

    public async Task ServeAsync(DataChannelRequest request, Action opened, CancellationToken ct)
    {
        using var hold = session.Hold();
        WebSocket channel;
        using (var limit = new CancellationTokenSource(OpenLimit))
        using (var connecting = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token))
            channel = await control.ConnectAsync(request, connecting.Token);
        using (channel)
        {
            opened();
            log.Info($"The data channel {request.Channel} is open.");
            await session.EnsureAsync(ct);
            using var toRunner = await runner.ConnectAsync(ct);
            await RunnerBridge.RelayAsync(channel, toRunner, ct);
            log.Info($"The data channel {request.Channel} closed; its run ended.");
        }
    }
}
