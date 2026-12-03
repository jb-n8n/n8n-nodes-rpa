using System.Buffers.Binary;
using System.Net;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Text;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// The client end of a WebSocket (RFC 6455) to RPA Control over a stream, with the frame rules of rpa-control/1
/// (docs/reference/rpa-control-protocol.md, Conventions). Every size limit is checked on a frame's declared length when
/// its header arrives, before the payload is read: a message longer than the caller's limit, or of more than
/// MaxFragments fragments, closes with too_large's close code (1009). A length not written in the fewest bytes, a
/// control frame longer than 125 bytes or fragmented, a fragment that is empty but not the last, a continuation without
/// a message or a new message inside one, a masked frame, a reserved bit, an unknown opcode and a close code outside
/// 1000 to 1003, 1007 to 1014 and 3000 to 4999 close with 1002; a text or close reason that is not UTF-8 closes with
/// 1007. Pings are answered with a pong. Frames it sends are masked with a new random key each, one at a time, and a
/// message goes out as one frame. No extension or subprotocol is offered or accepted.
/// </summary>
public sealed class ControlWebSocket : IControlSocket
{
    private const int OpContinuation = 0;
    private const int OpText = 1;
    private const int OpBinary = 2;
    private const int OpClose = 8;
    private const int OpPing = 9;
    private const int OpPong = 10;

    /// <summary>RFC 6455 5.5: a control frame's payload.</summary>
    private const int MaxControlPayload = 125;

    /// <summary>RFC 6455 7.4.1: a frame that breaks the protocol.</summary>
    private const int ProtocolError = 1002;

    /// <summary>RFC 6455 7.4.1: a text that is not UTF-8.</summary>
    private const int InvalidPayload = 1007;

    /// <summary>A message over the limit: too_large's close code and reason (the protocol's error table).</summary>
    private static readonly (int Code, string Reason) TooLarge = ControlMessages.CloseFor(ControlErrors.TooLarge);

    /// <summary>How long a close frame may take to write; the connection ends after a close either way, so a peer that
    /// stops reading cannot hold a stop.</summary>
    internal static readonly TimeSpan CloseWriteLimit = TimeSpan.FromSeconds(5);

    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    private readonly Stream _stream;
    private readonly IDisposable? _owner;
    private readonly TimeProvider _time;
    // One frame is written at a time: a stream (TLS) takes no overlapping writes.
    private readonly SemaphoreSlim _write = new(1, 1);
    private readonly byte[] _header = new byte[8];
    // The message being received. It lives across receives: a ping between two of its fragments is returned on its own.
    private MemoryStream? _message;
    private int _messageOpcode;
    private int _fragments;
    private bool _closeSent;
    // A close arrived, a rule was broken or a receive was cancelled: nothing more is read.
    private bool _ended;
    private int _disposed;

    /// <param name="stream">The connection after the upgrade.</param>
    /// <param name="owner">Disposed with the socket (the HTTP response that holds the connection).</param>
    /// <param name="time">The clock of the close's write limit (the system clock when null).</param>
    public ControlWebSocket(Stream stream, IDisposable? owner = null, TimeProvider? time = null)
    {
        _stream = stream;
        _owner = owner;
        _time = time ?? TimeProvider.System;
    }

    public async Task<ControlReceive> ReceiveAsync(int maxMessageBytes, CancellationToken ct)
    {
        if (_ended) throw new IOException("the WebSocket has ended");
        try
        {
            while (true)
            {
                await _stream.ReadExactlyAsync(_header.AsMemory(0, 2), ct);
                var fin = (_header[0] & 0x80) != 0;
                var reserved = _header[0] & 0x70;
                var opcode = _header[0] & 0x0f;
                var masked = (_header[1] & 0x80) != 0;
                long length = _header[1] & 0x7f;
                if (length == 126)
                {
                    await _stream.ReadExactlyAsync(_header.AsMemory(0, 2), ct);
                    length = BinaryPrimitives.ReadUInt16BigEndian(_header);
                    // RFC 6455 5.2: a length is written in the fewest bytes.
                    if (length < 126) throw await FailAsync(ProtocolError);
                }
                else if (length == 127)
                {
                    await _stream.ReadExactlyAsync(_header.AsMemory(0, 8), ct);
                    var declared = BinaryPrimitives.ReadUInt64BigEndian(_header);
                    if (declared > long.MaxValue || declared <= ushort.MaxValue) throw await FailAsync(ProtocolError);
                    length = (long)declared;
                }
                // A server never masks its frames, and no extension was agreed, so the reserved bits are 0.
                if (reserved != 0 || masked) throw await FailAsync(ProtocolError);

                if (opcode >= OpClose)
                {
                    if (!fin || length > MaxControlPayload) throw await FailAsync(ProtocolError);
                    var payload = new byte[length];
                    await _stream.ReadExactlyAsync(payload, ct);
                    switch (opcode)
                    {
                        case OpPing:
                            await SendFrameAsync(OpPong, payload, ct);
                            return ControlReceive.Ping;
                        case OpPong:
                            return ControlReceive.Pong;
                        case OpClose:
                            return await ClosedAsync(payload);
                        default:
                            throw await FailAsync(ProtocolError);
                    }
                }

                var inOrder = opcode switch
                {
                    OpContinuation => _message is not null,
                    OpText or OpBinary => _message is null,
                    _ => false,
                };
                if (!inOrder || (!fin && length == 0)) throw await FailAsync(ProtocolError);
                if (opcode != OpContinuation)
                {
                    _message = new MemoryStream();
                    _messageOpcode = opcode;
                    _fragments = 0;
                }
                var message = _message!;
                // Never a sum of a declared length: message.Length is at most maxMessageBytes, so the difference cannot
                // wrap, and length is checked against it before anything is read or allocated.
                if (++_fragments > ControlProtocol.MaxFragments || length > maxMessageBytes - message.Length)
                    throw await FailAsync(TooLarge.Code, TooLarge.Reason);
                var chunk = new byte[length];
                await _stream.ReadExactlyAsync(chunk, ct);
                message.Write(chunk);
                if (!fin) continue;

                _message = null;
                if (_messageOpcode == OpBinary) return ControlReceive.Binary;
                string text;
                try
                {
                    text = StrictUtf8.GetString(message.GetBuffer(), 0, (int)message.Length);
                }
                catch (DecoderFallbackException)
                {
                    throw await FailAsync(InvalidPayload);
                }
                return ControlReceive.OfText(text);
            }
        }
        catch (OperationCanceledException)
        {
            // A frame may be half read: the stream cannot be read on.
            _ended = true;
            throw;
        }
    }

    // The peer's close: checked, answered with the same code (none when it gave none), and returned.
    private async Task<ControlReceive> ClosedAsync(byte[] payload)
    {
        _ended = true;
        if (payload.Length == 1) throw await FailAsync(ProtocolError);
        if (payload.Length == 0)
        {
            await SendCloseAsync([]);
            return ControlReceive.Closed(1005, "");
        }
        int code = BinaryPrimitives.ReadUInt16BigEndian(payload);
        if (!IsValidCloseCode(code)) throw await FailAsync(ProtocolError);
        string reason;
        try
        {
            reason = StrictUtf8.GetString(payload, 2, payload.Length - 2);
        }
        catch (DecoderFallbackException)
        {
            throw await FailAsync(InvalidPayload);
        }
        await SendCloseAsync(payload[..2]);
        return ControlReceive.Closed(code, reason);
    }

    /// <summary>The close codes a peer may send (rpa-control/1, Conventions).</summary>
    public static bool IsValidCloseCode(int code) => code is (>= 1000 and <= 1003) or (>= 1007 and <= 1014) or (>= 3000 and <= 4999);

    private async Task<ControlFrameException> FailAsync(int code, string reason = "")
    {
        _ended = true;
        _message = null;
        await CloseAsync(code, reason);
        return new ControlFrameException(code);
    }

    public Task SendTextAsync(string text, CancellationToken ct) => SendFrameAsync(OpText, StrictUtf8.GetBytes(text), ct);

    public Task CloseAsync(int code, string reason)
    {
        var reasonBytes = Encoding.UTF8.GetBytes(reason);
        var payload = new byte[2 + Math.Min(reasonBytes.Length, MaxControlPayload - 2)];
        BinaryPrimitives.WriteUInt16BigEndian(payload, (ushort)code);
        Array.Copy(reasonBytes, 0, payload, 2, payload.Length - 2);
        return SendCloseAsync(payload);
    }

    // Best effort, within CloseWriteLimit: the connection ends after a close either way.
    private async Task SendCloseAsync(byte[] payload)
    {
        using var limit = new CancellationTokenSource(CloseWriteLimit, _time);
        try
        {
            await SendFrameAsync(OpClose, payload, limit.Token);
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or OperationCanceledException)
        {
        }
    }

    private async Task SendFrameAsync(int opcode, byte[] payload, CancellationToken ct)
    {
        await _write.WaitAsync(ct);
        try
        {
            // Nothing goes out after a close.
            if (_closeSent) return;
            if (opcode == OpClose) _closeSent = true;
            await _stream.WriteAsync(Frame(opcode, payload), ct);
            await _stream.FlushAsync(ct);
        }
        finally
        {
            _write.Release();
        }
    }

    /// <summary>One final frame from the client: masked with a new random key.</summary>
    private static byte[] Frame(int opcode, byte[] payload)
    {
        var headerLength = payload.Length < 126 ? 2 : payload.Length <= ushort.MaxValue ? 4 : 10;
        var frame = new byte[headerLength + 4 + payload.Length];
        frame[0] = (byte)(0x80 | opcode);
        if (headerLength == 2)
        {
            frame[1] = (byte)(0x80 | payload.Length);
        }
        else if (headerLength == 4)
        {
            frame[1] = 0x80 | 126;
            BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(2), (ushort)payload.Length);
        }
        else
        {
            frame[1] = 0x80 | 127;
            BinaryPrimitives.WriteUInt64BigEndian(frame.AsSpan(2), (ulong)payload.Length);
        }
        var mask = frame.AsSpan(headerLength, 4);
        RandomNumberGenerator.Fill(mask);
        var body = frame.AsSpan(headerLength + 4);
        payload.CopyTo(body);
        for (var i = 0; i < body.Length; i++) body[i] ^= mask[i & 3];
        return frame;
    }

    /// <summary>Ends the connection; a second call does nothing.</summary>
    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        _ended = true;
        await _stream.DisposeAsync();
        _owner?.Dispose();
    }
}

/// <summary>
/// Opens WebSockets to RPA Control through an HttpMessageHandler (HTTP/1.1 upgrade): its proxy and TLS settings apply.
/// It enforces its own rules, for every caller: https or wss only (plain http and ws only when AllowPlainLoopback is
/// set, which only tests do, and only to a loopback address); no header name or value with CR, LF or NUL; the upgrade
/// carries no credential of its own. A refusal reads at most MaxRefusalBodyBytes of the body to find RPA Control's
/// error code, and keeps nothing else of it; a longer body is not an error body. A refusal whose body breaks off (the
/// connection fails before the body ends) is no answer: it throws IOException, not ControlRefusedException. The
/// caller's token bounds the whole handshake, the refusal's body included (the connector cancels it after
/// ConnectTimeoutMs from the dial).
/// </summary>
public sealed class ControlWebSocketFactory : IControlSocketFactory
{
    private const string AcceptGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    // A header with one of these could end the header or the request early and add lines of its own.
    private static readonly char[] LineBreakers = ['\r', '\n', '\0'];
    private readonly HttpMessageInvoker _invoker;

    public ControlWebSocketFactory(HttpMessageHandler handler) => _invoker = new HttpMessageInvoker(handler, disposeHandler: false);

    /// <summary>Plain http and ws to a loopback address. Tests only: no setting, variable or file reaches it.</summary>
    internal bool AllowPlainLoopback { get; init; }

    /// <summary>A handler that follows no redirect (a header would go where the machine did not dial), keeps no cookie
    /// and sends no credential or client certificate; TLS 1.2 or 1.3 only, the certificate checked against the Windows
    /// trust store with no way to turn that off; the system proxy applies.</summary>
    public static SocketsHttpHandler DefaultHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        PreAuthenticate = false,
        ConnectTimeout = TimeSpan.FromSeconds(30),
        SslOptions = new SslClientAuthenticationOptions { EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13 },
    };

    public async Task<IControlSocket> ConnectAsync(Uri url, IReadOnlyDictionary<string, string> headers, CancellationToken ct)
    {
        var scheme = url.Scheme switch
        {
            "https" or "wss" => Uri.UriSchemeHttps,
            "http" or "ws" when AllowPlainLoopback && IPAddress.TryParse(url.Host, out var address) && IPAddress.IsLoopback(address) => Uri.UriSchemeHttp,
            _ => throw new ArgumentException("RPA Control's URL must start with https:// or wss://", nameof(url)),
        };
        foreach (var (name, value) in headers)
            if (name.IndexOfAny(LineBreakers) >= 0 || value.IndexOfAny(LineBreakers) >= 0)
                throw new ArgumentException("a header name or value holds CR, LF or NUL", nameof(headers));
        var key = Convert.ToBase64String(RandomNumberGenerator.GetBytes(16));
        using var request = new HttpRequestMessage(HttpMethod.Get, new UriBuilder(url) { Scheme = scheme }.Uri)
        {
            Version = HttpVersion.Version11,
            VersionPolicy = HttpVersionPolicy.RequestVersionExact,
        };
        request.Headers.TryAddWithoutValidation("Connection", "Upgrade");
        request.Headers.TryAddWithoutValidation("Upgrade", "websocket");
        request.Headers.TryAddWithoutValidation("Sec-WebSocket-Version", "13");
        request.Headers.TryAddWithoutValidation("Sec-WebSocket-Key", key);
        foreach (var (name, value) in headers)
            if (!request.Headers.TryAddWithoutValidation(name, value)) throw new ArgumentException($"the header {name} cannot be sent", nameof(headers));

        var response = await _invoker.SendAsync(request, ct);
        try
        {
            if (response.StatusCode != HttpStatusCode.SwitchingProtocols) throw await RefusalAsync(response, ct);
            if (UpgradeProblem(response, key) is { } problem) throw new IOException($"the answer to the WebSocket upgrade is not valid: {problem}");
            var stream = await response.Content.ReadAsStreamAsync(ct);
            return new ControlWebSocket(stream, response);
        }
        catch
        {
            response.Dispose();
            throw;
        }
    }

    /// <summary>The header of a 101 that is wrong (RFC 6455 4.1), or null.</summary>
    private static string? UpgradeProblem(HttpResponseMessage response, string key)
    {
        if (!Header(response, "Upgrade").Equals("websocket", StringComparison.OrdinalIgnoreCase)) return "Upgrade";
        if (!Header(response, "Connection").Split(',').Any(t => t.Trim().Equals("Upgrade", StringComparison.OrdinalIgnoreCase))) return "Connection";
        if (Header(response, "Sec-WebSocket-Accept") != AcceptFor(key)) return "Sec-WebSocket-Accept";
        if (response.Headers.NonValidated.Contains("Sec-WebSocket-Extensions")) return "Sec-WebSocket-Extensions";
        if (response.Headers.NonValidated.Contains("Sec-WebSocket-Protocol")) return "Sec-WebSocket-Protocol";
        return null;
    }

    /// <summary>The Sec-WebSocket-Accept a server answers for a key.</summary>
    public static string AcceptFor(string key) => Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(key + AcceptGuid)));

    private static string Header(HttpResponseMessage response, string name) =>
        response.Headers.NonValidated.TryGetValues(name, out var values) ? values.ToString() : "";

    private static async Task<ControlRefusedException> RefusalAsync(HttpResponseMessage response, CancellationToken ct)
    {
        string? code = null;
        if (await ReadBoundedAsync(response.Content, ControlProtocol.MaxRefusalBodyBytes, ct) is { } body)
        {
            try
            {
                code = ControlMessages.ParseErrorAnswer(StrictUtf8.GetString(body)).Error;
            }
            catch (Exception e) when (e is ControlProtocolException or DecoderFallbackException)
            {
                // Not RPA Control's error body (a proxy's page): the status alone decides.
            }
        }
        // Every Retry-After header: one in whole seconds counts; two or more, or any other form, count as none.
        IReadOnlyList<string> retryAfterValues = response.Headers.NonValidated.TryGetValues("Retry-After", out var values) ? values.ToArray() : [];
        return new ControlRefusedException((int)response.StatusCode, code, ControlReconnect.RetryAfterSeconds(retryAfterValues));
    }

    // The body, or null when it is longer than max (not an error body of the protocol). A body that breaks off throws
    // IOException: the refusal is no answer.
    private static async Task<byte[]?> ReadBoundedAsync(HttpContent content, int max, CancellationToken ct)
    {
        try
        {
            await using var stream = await content.ReadAsStreamAsync(ct);
            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            int read;
            while ((read = await stream.ReadAsync(chunk, ct)) > 0)
            {
                if (buffer.Length + read > max) return null;
                buffer.Write(chunk, 0, read);
            }
            return buffer.ToArray();
        }
        catch (Exception e) when (e is IOException or HttpRequestException)
        {
            throw new IOException("the refusal ended before its body did", e);
        }
    }
}
