namespace Rpa.Supervisor.Core.Control;

/// <summary>What a receive on a WebSocket to RPA Control gave: a whole text or binary message, a ping (already answered
/// with a pong), a pong, or the peer's close.</summary>
public enum ControlReceiveKind
{
    Text,
    Binary,
    Ping,
    Pong,
    Close,
}

/// <param name="Text">The message, for Text.</param>
/// <param name="CloseCode">The peer's close code, for Close (1005 when its close frame had none).</param>
/// <param name="CloseReason">The peer's close reason, for Close ("" when there was none).</param>
public sealed record ControlReceive(ControlReceiveKind Kind, string? Text = null, int CloseCode = 0, string CloseReason = "")
{
    public static readonly ControlReceive Ping = new(ControlReceiveKind.Ping);
    public static readonly ControlReceive Pong = new(ControlReceiveKind.Pong);
    public static readonly ControlReceive Binary = new(ControlReceiveKind.Binary);

    public static ControlReceive OfText(string text) => new(ControlReceiveKind.Text, text);

    public static ControlReceive Closed(int code, string reason) => new(ControlReceiveKind.Close, CloseCode: code, CloseReason: reason);
}

/// <summary>A WebSocket to RPA Control. Receives are made by one caller at a time; sends may come from several and go
/// out whole, one after the other.</summary>
public interface IControlSocket : IAsyncDisposable
{
    /// <summary>The next message, ping, pong or close. A message longer than maxMessageBytes, or a frame that breaks the
    /// frame rules of rpa-control/1, closes the socket (with 1009, 1002 or 1007) and throws ControlFrameException. A
    /// connection that ends without a close throws IOException.</summary>
    Task<ControlReceive> ReceiveAsync(int maxMessageBytes, CancellationToken ct);

    Task SendTextAsync(string text, CancellationToken ct);

    /// <summary>Sends a close frame (once; later calls do nothing). It does not wait for the peer's close.</summary>
    Task CloseAsync(int code, string reason);
}

/// <summary>Opens WebSockets to RPA Control: the machine leg here, data channels later. A refusal over HTTP throws
/// ControlRefusedException; anything else that keeps the connection from opening throws the transport's exception.</summary>
public interface IControlSocketFactory
{
    Task<IControlSocket> ConnectAsync(Uri url, IReadOnlyDictionary<string, string> headers, CancellationToken ct);
}

/// <summary>RPA Control (or something in front of it) refused the WebSocket upgrade over HTTP. Code is the error code of
/// RPA Control's JSON error body, or null when the body was not one (a proxy's page). The body itself is not kept, and
/// the message holds only the status and the code.</summary>
public sealed class ControlRefusedException(int status, string? code, long? retryAfterSeconds)
    : Exception($"refused over HTTP: {status}{(code is null ? "" : $" {code}")}")
{
    public int Status { get; } = status;
    public string? Code { get; } = code;

    /// <summary>The answer's Retry-After in whole seconds as ControlReconnect.RetryAfterSeconds reads every Retry-After
    /// header (at most MaxRetryAfterSeconds; none when there were two or more); ControlReconnect.DelayMs caps it again.</summary>
    public long? RetryAfterSeconds { get; } = retryAfterSeconds;
}

/// <summary>A frame RPA Control sent broke the WebSocket frame rules or a size limit; the socket was closed with
/// CloseCode (1002 a protocol error, 1007 a text that is not UTF-8, 1009 too large).</summary>
public sealed class ControlFrameException(int closeCode)
    : Exception($"the WebSocket was closed with {closeCode}: a frame broke the frame rules or a size limit")
{
    public int CloseCode { get; } = closeCode;
}
