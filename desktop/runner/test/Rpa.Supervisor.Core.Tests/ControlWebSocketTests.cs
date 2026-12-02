using System.Buffers.Binary;
using System.Net;
using System.Text;
using System.Threading.Channels;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The WebSocket the connector speaks to RPA Control, over a stream in memory: the frame rules of
/// rpa-control/1 on what it receives, and how the upgrade and its refusals are read.</summary>
public sealed class ControlWebSocketTests
{
    private const int Limit = 1024 * 1024;

    /// <summary>A connection in memory: the test feeds what the server sends and reads what the client wrote.</summary>
    private sealed class ScriptedStream : Stream
    {
        private readonly Channel<byte[]> _in = Channel.CreateUnbounded<byte[]>();
        private readonly MemoryStream _written = new();
        private byte[] _current = [];
        private int _offset;

        public bool Disposed { get; private set; }

        public void Feed(byte[] bytes) => _in.Writer.TryWrite(bytes);

        public void End() => _in.Writer.TryComplete();

        public byte[] Written()
        {
            lock (_written) return _written.ToArray();
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            while (_offset >= _current.Length)
            {
                if (!await _in.Reader.WaitToReadAsync(cancellationToken)) return 0;
                if (_in.Reader.TryRead(out var next))
                {
                    _current = next;
                    _offset = 0;
                }
            }
            var n = Math.Min(buffer.Length, _current.Length - _offset);
            _current.AsMemory(_offset, n).CopyTo(buffer);
            _offset += n;
            return n;
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            lock (_written) _written.Write(buffer.Span);
            return ValueTask.CompletedTask;
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            lock (_written) _written.Write(buffer, offset, count);
        }

        public override Task FlushAsync(CancellationToken cancellationToken) => Task.CompletedTask;

        public override void Flush()
        {
        }

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();

        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        protected override void Dispose(bool disposing)
        {
            Disposed = true;
            base.Dispose(disposing);
        }
    }

    /// <summary>A frame as a server sends it (unmasked unless masked is set).</summary>
    private static byte[] Frame(int opcode, byte[] payload, bool fin = true, bool masked = false, int reserved = 0)
    {
        var header = new List<byte> { (byte)((fin ? 0x80 : 0) | reserved | opcode) };
        var maskBit = masked ? 0x80 : 0;
        if (payload.Length < 126)
        {
            header.Add((byte)(maskBit | payload.Length));
        }
        else if (payload.Length <= ushort.MaxValue)
        {
            header.Add((byte)(maskBit | 126));
            header.Add((byte)(payload.Length >> 8));
            header.Add((byte)payload.Length);
        }
        else
        {
            header.Add((byte)(maskBit | 127));
            var length = new byte[8];
            BinaryPrimitives.WriteUInt64BigEndian(length, (ulong)payload.Length);
            header.AddRange(length);
        }
        if (masked) header.AddRange(new byte[4]);
        return [.. header, .. payload];
    }

    /// <summary>A frame header alone, declaring a length.</summary>
    private static byte[] Header(int opcode, ulong length, bool fin = true)
    {
        var header = new byte[10];
        header[0] = (byte)((fin ? 0x80 : 0) | opcode);
        header[1] = 127;
        BinaryPrimitives.WriteUInt64BigEndian(header.AsSpan(2), length);
        return header;
    }

    private static byte[] Text(string text) => Encoding.UTF8.GetBytes(text);

    private static byte[] ClosePayload(int code, string reason = "")
    {
        var payload = new byte[2 + Encoding.UTF8.GetByteCount(reason)];
        BinaryPrimitives.WriteUInt16BigEndian(payload, (ushort)code);
        Encoding.UTF8.GetBytes(reason, payload.AsSpan(2));
        return payload;
    }

    /// <summary>The frames the client wrote, unmasked; every one must be masked and final.</summary>
    private static List<(int Opcode, byte[] Payload)> ClientFrames(byte[] bytes)
    {
        var frames = new List<(int, byte[])>();
        var i = 0;
        while (i < bytes.Length)
        {
            Assert.Equal(0x80, bytes[i] & 0xf0);
            var opcode = bytes[i] & 0x0f;
            Assert.Equal(0x80, bytes[i + 1] & 0x80);
            long length = bytes[i + 1] & 0x7f;
            i += 2;
            if (length == 126)
            {
                length = BinaryPrimitives.ReadUInt16BigEndian(bytes.AsSpan(i));
                i += 2;
            }
            else if (length == 127)
            {
                length = (long)BinaryPrimitives.ReadUInt64BigEndian(bytes.AsSpan(i));
                i += 8;
            }
            var mask = bytes.AsSpan(i, 4).ToArray();
            i += 4;
            var payload = bytes.AsSpan(i, (int)length).ToArray();
            for (var j = 0; j < payload.Length; j++) payload[j] ^= mask[j & 3];
            i += (int)length;
            frames.Add((opcode, payload));
        }
        return frames;
    }

    private static (int Code, string Reason) CloseOf(byte[] payload) =>
        (BinaryPrimitives.ReadUInt16BigEndian(payload), Encoding.UTF8.GetString(payload, 2, payload.Length - 2));

    private static async Task<ControlReceive> Receive(ScriptedStream stream, int limit = Limit, params byte[][] frames)
    {
        foreach (var frame in frames) stream.Feed(frame);
        return await new ControlWebSocket(stream).ReceiveAsync(limit, CancellationToken.None).WaitAsync(Patience.Limit);
    }

    /// <summary>Feeds frames and expects the socket to close with closeCode (and a close frame saying so).</summary>
    private static async Task Refused(int closeCode, params byte[][] frames)
    {
        var stream = new ScriptedStream();
        foreach (var frame in frames) stream.Feed(frame);
        var socket = new ControlWebSocket(stream);
        var e = await Assert.ThrowsAsync<ControlFrameException>(async () =>
        {
            while (true) await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit);
        });
        Assert.Equal(closeCode, e.CloseCode);
        var close = Assert.Single(ClientFrames(stream.Written()), f => f.Opcode == 8);
        Assert.Equal(closeCode, CloseOf(close.Payload).Code);
    }

    // ---- receiving

    [Theory]
    [InlineData(0)]
    [InlineData(125)]
    [InlineData(126)]
    [InlineData(65_535)]
    [InlineData(65_536)]
    public async Task A_text_of_any_frame_length_arrives_whole(int length)
    {
        var text = new string('a', length);

        var received = await Receive(new ScriptedStream(), Limit, Frame(1, Text(text)));

        Assert.Equal(ControlReceive.OfText(text), received);
    }

    [Fact]
    public async Task Fragments_make_one_message_and_a_ping_between_them_is_answered_on_its_own()
    {
        var stream = new ScriptedStream();
        stream.Feed(Frame(1, Text("{\"type\":"), fin: false));
        stream.Feed(Frame(9, Text("are you there")));
        stream.Feed(Frame(0, Text("\"welcome\"}")));
        var socket = new ControlWebSocket(stream);

        Assert.Equal(ControlReceive.Ping, await socket.ReceiveAsync(Limit, CancellationToken.None));
        Assert.Equal(ControlReceive.OfText("{\"type\":\"welcome\"}"), await socket.ReceiveAsync(Limit, CancellationToken.None));
        var pong = Assert.Single(ClientFrames(stream.Written()));
        Assert.Equal(10, pong.Opcode);
        Assert.Equal(Text("are you there"), pong.Payload);
    }

    [Fact]
    public async Task A_pong_and_a_binary_message_are_reported_by_kind()
    {
        var stream = new ScriptedStream();
        stream.Feed(Frame(10, []));
        stream.Feed(Frame(2, [1, 2, 3]));
        var socket = new ControlWebSocket(stream);

        Assert.Equal(ControlReceive.Pong, await socket.ReceiveAsync(Limit, CancellationToken.None));
        Assert.Equal(ControlReceive.Binary, await socket.ReceiveAsync(Limit, CancellationToken.None));
    }

    [Fact]
    public async Task A_message_over_the_limit_closes_with_1009_on_its_declared_length_before_its_payload()
    {
        // Only the header arrives: the refusal cannot have waited for the payload.
        var stream = new ScriptedStream();
        stream.Feed(Header(1, 4097));
        var socket = new ControlWebSocket(stream);

        var e = await Assert.ThrowsAsync<ControlFrameException>(() => socket.ReceiveAsync(4096, CancellationToken.None).WaitAsync(Patience.Limit));

        Assert.Equal(1009, e.CloseCode);
        Assert.Equal((1009, "too_large"), CloseOf(Assert.Single(ClientFrames(stream.Written())).Payload));
    }

    [Fact]
    public async Task A_message_exactly_at_the_limit_is_taken_and_its_fragments_count_together()
    {
        var stream = new ScriptedStream();
        stream.Feed(Frame(1, Text(new string('a', 4000)), fin: false));
        stream.Feed(Frame(0, Text(new string('b', 96))));
        Assert.Equal(4096, (await new ControlWebSocket(stream).ReceiveAsync(4096, CancellationToken.None)).Text!.Length);

        var over = new ScriptedStream();
        over.Feed(Frame(1, Text(new string('a', 4000)), fin: false));
        over.Feed(Frame(0, Text(new string('b', 97))));
        var e = await Assert.ThrowsAsync<ControlFrameException>(() => new ControlWebSocket(over).ReceiveAsync(4096, CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(1009, e.CloseCode);
    }

    [Fact]
    public async Task More_than_8192_fragments_close_with_1009()
    {
        var frames = new List<byte[]> { Frame(1, Text("a"), fin: false) };
        for (var i = 1; i < ControlProtocol.MaxFragments; i++) frames.Add(Frame(0, Text("a"), fin: false));
        frames.Add(Frame(0, Text("a")));

        await Refused(1009, [.. frames]);
    }

    [Fact]
    public async Task Exactly_8192_fragments_make_a_message()
    {
        var frames = new List<byte[]> { Frame(1, Text("a"), fin: false) };
        for (var i = 2; i < ControlProtocol.MaxFragments; i++) frames.Add(Frame(0, Text("a"), fin: false));
        frames.Add(Frame(0, Text("a")));

        var received = await Receive(new ScriptedStream(), Limit, [.. frames]);

        Assert.Equal(ControlProtocol.MaxFragments, received.Text!.Length);
    }

    public static TheoryData<string, byte[][]> ProtocolErrors() => new()
    {
        { "a control frame over 125 bytes", [Frame(9, new byte[126])] },
        { "a fragmented control frame", [Frame(9, [1], fin: false)] },
        { "an empty fragment that is not the last", [Frame(1, [], fin: false)] },
        { "a continuation without a message", [Frame(0, Text("a"))] },
        { "a new message inside one", [Frame(1, Text("a"), fin: false), Frame(1, Text("b"))] },
        { "a masked frame", [Frame(1, Text("a"), masked: true)] },
        { "a reserved bit", [Frame(1, Text("a"), reserved: 0x40)] },
        { "an unknown data opcode", [Frame(3, Text("a"))] },
        { "an unknown control opcode", [Frame(11, [])] },
        { "a close payload of one byte", [Frame(8, [3])] },
        { "a length with its top bit set", [Header(1, 0x8000_0000_0000_0000)] },
    };

    [Theory]
    [MemberData(nameof(ProtocolErrors))]
    public async Task A_frame_that_breaks_the_rules_closes_with_1002(string what, byte[][] frames)
    {
        Assert.NotEmpty(what);
        await Refused(1002, frames);
    }

    [Fact]
    public async Task A_text_or_close_reason_that_is_not_UTF_8_closes_with_1007()
    {
        await Refused(1007, Frame(1, [0x7b, 0xc3, 0x28, 0x7d]));
        await Refused(1007, Frame(8, [.. ClosePayload(1000), 0xff]));
    }

    [Theory]
    [InlineData(1000)]
    [InlineData(1003)]
    [InlineData(1007)]
    [InlineData(1012)]
    [InlineData(1014)]
    [InlineData(3000)]
    [InlineData(4410)]
    [InlineData(4999)]
    public async Task A_close_with_a_code_a_peer_may_send_is_returned_and_answered(int code)
    {
        var stream = new ScriptedStream();

        var received = await Receive(stream, Limit, Frame(8, ClosePayload(code, "machine_revoked")));

        Assert.Equal(ControlReceive.Closed(code, "machine_revoked"), received);
        var answer = Assert.Single(ClientFrames(stream.Written()));
        Assert.Equal(8, answer.Opcode);
        Assert.Equal((code, ""), CloseOf(answer.Payload));
    }

    [Theory]
    [InlineData(999)]
    [InlineData(1004)]
    [InlineData(1005)]
    [InlineData(1006)]
    [InlineData(1015)]
    [InlineData(2999)]
    [InlineData(5000)]
    public async Task A_close_with_a_code_no_peer_may_send_closes_with_1002(int code)
    {
        await Refused(1002, Frame(8, ClosePayload(code)));
    }

    [Fact]
    public async Task A_close_without_a_code_is_returned_as_1005_and_answered_without_one()
    {
        var stream = new ScriptedStream();

        Assert.Equal(ControlReceive.Closed(1005, ""), await Receive(stream, Limit, Frame(8, [])));
        Assert.Empty(Assert.Single(ClientFrames(stream.Written())).Payload);
    }

    [Fact]
    public async Task A_connection_that_ends_without_a_close_throws_IOException()
    {
        var stream = new ScriptedStream();
        stream.Feed(Frame(1, Text("{"), fin: false));
        stream.End();

        await Assert.ThrowsAnyAsync<IOException>(() => new ControlWebSocket(stream).ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
    }

    // ---- sending

    [Fact]
    public async Task Texts_go_out_masked_in_one_frame_and_nothing_goes_out_after_a_close()
    {
        var stream = new ScriptedStream();
        var socket = new ControlWebSocket(stream);
        var big = new string('x', 70_000);

        await socket.SendTextAsync("{\"type\":\"auth\"}", CancellationToken.None);
        await socket.SendTextAsync(big, CancellationToken.None);
        await socket.CloseAsync(4400, "invalid_message");
        await socket.SendTextAsync("late", CancellationToken.None);
        await socket.CloseAsync(1000, "");

        var frames = ClientFrames(stream.Written());
        Assert.Equal([1, 1, 8], frames.Select(f => f.Opcode));
        Assert.Equal("{\"type\":\"auth\"}", Encoding.UTF8.GetString(frames[0].Payload));
        Assert.Equal(big, Encoding.UTF8.GetString(frames[1].Payload));
        Assert.Equal((4400, "invalid_message"), CloseOf(frames[2].Payload));
    }

    [Fact]
    public async Task Disposing_the_socket_disposes_the_connection()
    {
        var stream = new ScriptedStream();

        await new ControlWebSocket(stream).DisposeAsync();

        Assert.True(stream.Disposed);
    }

    // ---- the upgrade

    /// <summary>Answers the upgrade as a server would, or with a refusal; keeps the request.</summary>
    private sealed class UpgradeHandler(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public HttpRequestMessage? Request { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Request = request;
            return Task.FromResult(answer(request));
        }
    }

    /// <summary>The connection after a 101, as SocketsHttpHandler hands it over: a stream that reads and writes.</summary>
    private sealed class ConnectionContent(Stream stream) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream target, TransportContext? context) => throw new NotSupportedException();

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }

        protected override Task<Stream> CreateContentReadStreamAsync() => Task.FromResult(stream);
    }

    private static HttpResponseMessage Upgrade(HttpRequestMessage request, Stream connection, string? accept = null)
    {
        var response = new HttpResponseMessage(HttpStatusCode.SwitchingProtocols) { Content = new ConnectionContent(connection) };
        response.Headers.TryAddWithoutValidation("Upgrade", "websocket");
        response.Headers.TryAddWithoutValidation("Connection", "Upgrade");
        response.Headers.TryAddWithoutValidation("Sec-WebSocket-Accept",
            accept ?? ControlWebSocketFactory.AcceptFor(request.Headers.GetValues("Sec-WebSocket-Key").Single()));
        return response;
    }

    private static HttpResponseMessage Refusal(int status, string body, params string[] retryAfter)
    {
        var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(body) };
        foreach (var value in retryAfter) response.Headers.TryAddWithoutValidation("Retry-After", value);
        return response;
    }

    private static Task<IControlSocket> Connect(UpgradeHandler handler, string url = "wss://rpa.example.com/v1/machine", Dictionary<string, string>? headers = null) =>
        new ControlWebSocketFactory(handler).ConnectAsync(new Uri(url), headers ?? new Dictionary<string, string>(), CancellationToken.None);

    [Fact]
    public async Task The_upgrade_asks_for_a_WebSocket_over_HTTPS_and_the_connection_carries_frames()
    {
        var connection = new ScriptedStream();
        var handler = new UpgradeHandler(r => Upgrade(r, connection));

        var socket = await Connect(handler, headers: new() { ["Authorization"] = "RPA-Signature id sig" });

        var request = handler.Request!;
        Assert.Equal(new Uri("https://rpa.example.com/v1/machine"), request.RequestUri);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal(HttpVersion.Version11, request.Version);
        Assert.Equal("websocket", request.Headers.GetValues("Upgrade").Single());
        Assert.Equal("13", request.Headers.GetValues("Sec-WebSocket-Version").Single());
        Assert.Equal(16, Convert.FromBase64String(request.Headers.GetValues("Sec-WebSocket-Key").Single()).Length);
        Assert.Equal("RPA-Signature id sig", request.Headers.GetValues("Authorization").Single());
        connection.Feed(Frame(1, Text("{}")));
        Assert.Equal(ControlReceive.OfText("{}"), await socket.ReceiveAsync(Limit, CancellationToken.None));
    }

    [Fact]
    public async Task An_upgrade_answer_with_the_wrong_accept_value_is_refused()
    {
        var handler = new UpgradeHandler(r => Upgrade(r, new ScriptedStream(), accept: "dGhlIHNhbXBsZSBub25jZQ=="));

        await Assert.ThrowsAsync<IOException>(() => Connect(handler));
    }

    [Fact]
    public void The_default_handler_follows_no_redirect_and_sends_no_cookie()
    {
        using var handler = ControlWebSocketFactory.DefaultHandler();

        Assert.False(handler.AllowAutoRedirect);
        Assert.False(handler.UseCookies);
    }

    [Theory]
    [InlineData(410, "{\"error\":\"machine_revoked\",\"message\":\"The machine was revoked.\"}", "machine_revoked")]
    [InlineData(409, "{\"error\":\"a_later_code\",\"message\":\"\"}", "a_later_code")]
    [InlineData(403, "<html><body>Forbidden by the proxy</body></html>", null)]
    [InlineData(410, "{\"error\":\"Machine_Revoked\",\"message\":\"\"}", null)]
    [InlineData(410, "", null)]
    public async Task A_refusal_keeps_RPA_Control_s_error_code_and_nothing_else_of_the_body(int status, string body, string? code)
    {
        var e = await Assert.ThrowsAsync<ControlRefusedException>(() => Connect(new UpgradeHandler(_ => Refusal(status, body))));

        Assert.Equal(status, e.Status);
        Assert.Equal(code, e.Code);
        Assert.Null(e.RetryAfterSeconds);
    }

    [Fact]
    public async Task A_refusal_body_over_1_MiB_is_not_read_as_an_error()
    {
        var body = "{\"error\":\"machine_revoked\",\"message\":\"" + new string('x', Limit) + "\"}";

        var e = await Assert.ThrowsAsync<ControlRefusedException>(() => Connect(new UpgradeHandler(_ => Refusal(410, body))));

        Assert.Null(e.Code);
    }

    [Theory]
    [InlineData(new[] { "5" }, 5L)]
    [InlineData(new[] { "7200" }, 7200L)]
    [InlineData(new[] { "Wed, 21 Oct 2026 07:28:00 GMT" }, null)]
    [InlineData(new[] { "1.5" }, null)]
    [InlineData(new[] { "5", "6" }, null)]
    public async Task A_refusal_carries_one_Retry_After_in_whole_seconds(string[] values, long? seconds)
    {
        var e = await Assert.ThrowsAsync<ControlRefusedException>(() =>
            Connect(new UpgradeHandler(_ => Refusal(503, "{\"error\":\"not_leader\",\"message\":\"\"}", values))));

        Assert.Equal(seconds, e.RetryAfterSeconds);
    }

    [Theory]
    [InlineData("5", 5L)]
    [InlineData(" 7\t", 7L)]
    [InlineData("0", 0L)]
    [InlineData("123456789012345", 123456789012345L)]
    [InlineData("1234567890123456", null)]
    [InlineData("-1", null)]
    [InlineData("+5", null)]
    [InlineData("5s", null)]
    [InlineData("", null)]
    [InlineData(null, null)]
    [InlineData("５", null)]
    public void Retry_After_is_read_as_whole_seconds_only(string? value, long? seconds)
    {
        Assert.Equal(seconds, Backoff.ReadRetryAfter(value));
    }

    [Fact]
    public async Task A_refusal_s_message_holds_no_part_of_its_body()
    {
        const string Token = "rpa_et_MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM";
        var body = "{\"error\":\"forbidden\",\"message\":\"" + Token + "\"}";

        var e = await Assert.ThrowsAsync<ControlRefusedException>(() => Connect(new UpgradeHandler(_ => Refusal(403, body))));

        Assert.Equal("forbidden", e.Code);
        Assert.DoesNotContain(Token, e.Message);
        Assert.DoesNotContain(Token, e.ToString());
    }
}
