using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Microsoft.Extensions.Time.Testing;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The WebSocket the connector speaks to RPA Control, over a stream in memory: the frame rules of
/// rpa-control/1 on what it receives, and how the upgrade and its refusals are read.</summary>
public sealed class ControlWebSocketTests
{
    private const int Limit = 1024 * 1024;

    /// <summary>A connection in memory: the test feeds what the server sends and reads what the client wrote. Like a TLS
    /// stream, it throws on a write that starts while another is under way.</summary>
    private sealed class ScriptedStream : Stream
    {
        private readonly Channel<byte[]> _in = Channel.CreateUnbounded<byte[]>();
        private readonly MemoryStream _written = new();
        private byte[] _current = [];
        private int _offset;
        private int _writing;
        private Exception? _break;

        /// <summary>When set, every write waits for it (or for its token) before its bytes count as written.</summary>
        public Task? WritesWait { get; init; }

        public int Disposals { get; private set; }

        public void Feed(byte[] bytes) => _in.Writer.TryWrite(bytes);

        public void End() => _in.Writer.TryComplete();

        /// <summary>The connection breaks off once what was fed is read: the next read throws error.</summary>
        public void Break(Exception error)
        {
            _break = error;
            _in.Writer.TryComplete();
        }

        public byte[] Written()
        {
            lock (_written) return _written.ToArray();
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            while (_offset >= _current.Length)
            {
                if (!await _in.Reader.WaitToReadAsync(cancellationToken)) return _break is { } error ? throw error : 0;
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

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref _writing) > 1)
            {
                Interlocked.Decrement(ref _writing);
                throw new InvalidOperationException("a write started while another was under way");
            }
            try
            {
                if (WritesWait is { } wait) await wait.WaitAsync(cancellationToken);
                lock (_written) _written.Write(buffer.Span);
            }
            finally
            {
                Interlocked.Decrement(ref _writing);
            }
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
            Disposals++;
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

    /// <summary>A frame header alone, declaring a length in the 16-bit form (126 to 65,535).</summary>
    private static byte[] Header16(int opcode, ushort length) => [(byte)(0x80 | opcode), 126, (byte)(length >> 8), (byte)length];

    /// <summary>A frame header alone, declaring a length in the 64-bit form.</summary>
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

        Assert.Equal(ControlReceive.Ping, await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(ControlReceive.OfText("{\"type\":\"welcome\"}"), await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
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

        Assert.Equal(ControlReceive.Pong, await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(ControlReceive.Binary, await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
    }

    [Fact]
    public async Task A_frame_that_arrives_in_pieces_is_read_whole()
    {
        var frame = Frame(1, Text("{\"type\":\"welcome\"}"));
        var stream = new ScriptedStream();

        // One byte of the header, the rest of it with part of the payload, then the rest of the payload.
        var received = await Receive(stream, Limit, frame[..1], frame[1..5], frame[5..]);

        Assert.Equal(ControlReceive.OfText("{\"type\":\"welcome\"}"), received);
    }

    [Fact]
    public async Task A_message_over_the_limit_closes_with_1009_on_its_declared_length_before_its_payload()
    {
        // Only the header arrives: the refusal cannot have waited for the payload.
        var stream = new ScriptedStream();
        stream.Feed(Header16(1, 4097));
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
        Assert.Equal(4096, (await new ControlWebSocket(stream).ReceiveAsync(4096, CancellationToken.None).WaitAsync(Patience.Limit)).Text!.Length);

        var over = new ScriptedStream();
        over.Feed(Frame(1, Text(new string('a', 4000)), fin: false));
        over.Feed(Frame(0, Text(new string('b', 97))));
        var e = await Assert.ThrowsAsync<ControlFrameException>(() => new ControlWebSocket(over).ReceiveAsync(4096, CancellationToken.None).WaitAsync(Patience.Limit));
        Assert.Equal(1009, e.CloseCode);
    }

    [Fact]
    public async Task A_continuation_whose_declared_length_would_wrap_the_message_size_closes_with_1009()
    {
        // A 1-byte first fragment, then a continuation declaring 2^63 - 1 bytes: 1 + that is past long.MaxValue.
        await Refused(1009, [0x01, 0x01, 0x61], [0x80, 0x7F, 0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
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
        { "a 16-bit length under 126", [[0x81, 0x7E, 0x00, 0x05, .. Text("hello")]] },
        { "a 64-bit length under 65,536", [[.. Header(1, 300), .. new byte[300]]] },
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

    [Theory]
    // Inside the 16-bit length.
    [InlineData(new byte[] { 0x81, 0x7E, 0x01 })]
    // Inside the payload.
    [InlineData(new byte[] { 0x81, 0x05, 0x68, 0x65 })]
    public async Task A_connection_that_ends_inside_a_frame_throws_IOException(byte[] bytes)
    {
        var stream = new ScriptedStream();
        stream.Feed(bytes);
        stream.End();

        await Assert.ThrowsAnyAsync<IOException>(() => new ControlWebSocket(stream).ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
    }

    [Fact]
    public async Task A_receive_cancelled_inside_a_frame_ends_the_socket()
    {
        var stream = new ScriptedStream();
        stream.Feed([0x81, 0x05, 0x68, 0x65]);
        var socket = new ControlWebSocket(stream);
        using var cancel = new CancellationTokenSource();
        var receive = socket.ReceiveAsync(Limit, cancel.Token);

        cancel.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => receive.WaitAsync(Patience.Limit));
        // The rest of the frame arrives, but the stream cannot be read on from the middle of a frame.
        stream.Feed([0x6c, 0x6c, 0x6f]);
        await Assert.ThrowsAsync<IOException>(() => socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
    }

    // ---- sending

    [Fact]
    public async Task Texts_go_out_masked_in_one_frame_and_nothing_goes_out_after_a_close()
    {
        var stream = new ScriptedStream();
        var socket = new ControlWebSocket(stream);
        var big = new string('x', 70_000);

        await socket.SendTextAsync("{\"type\":\"auth\"}", CancellationToken.None).WaitAsync(Patience.Limit);
        await socket.SendTextAsync(big, CancellationToken.None).WaitAsync(Patience.Limit);
        await socket.CloseAsync(4400, "invalid_message").WaitAsync(Patience.Limit);
        await socket.SendTextAsync("late", CancellationToken.None).WaitAsync(Patience.Limit);
        await socket.CloseAsync(1000, "").WaitAsync(Patience.Limit);

        var frames = ClientFrames(stream.Written());
        Assert.Equal([1, 1, 8], frames.Select(f => f.Opcode));
        Assert.Equal("{\"type\":\"auth\"}", Encoding.UTF8.GetString(frames[0].Payload));
        Assert.Equal(big, Encoding.UTF8.GetString(frames[1].Payload));
        Assert.Equal((4400, "invalid_message"), CloseOf(frames[2].Payload));
    }

    [Fact]
    public async Task Each_frame_gets_its_own_mask_and_no_payload_goes_out_in_clear()
    {
        var stream = new ScriptedStream();
        var socket = new ControlWebSocket(stream);
        var payload = Text("rpa_ck_0123456789abcdefghijklmno");
        Assert.Equal(32, payload.Length);

        await socket.SendTextAsync(Encoding.UTF8.GetString(payload), CancellationToken.None).WaitAsync(Patience.Limit);
        await socket.SendTextAsync(Encoding.UTF8.GetString(payload), CancellationToken.None).WaitAsync(Patience.Limit);

        // Each frame: 2 header bytes, a 4-byte mask, 32 payload bytes.
        var written = stream.Written();
        Assert.Equal(2 * (2 + 4 + 32), written.Length);
        Assert.NotEqual(written[2..6], written[40..44]);
        Assert.DoesNotContain(Convert.ToHexString(payload), Convert.ToHexString(written));
        Assert.All(ClientFrames(written), f => Assert.Equal(payload, f.Payload));
    }

    [Fact]
    public async Task Two_sends_at_once_go_out_one_after_the_other_and_whole()
    {
        var writes = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stream = new ScriptedStream { WritesWait = writes.Task };
        var socket = new ControlWebSocket(stream);

        var first = socket.SendTextAsync(new string('a', 300), CancellationToken.None);
        var second = socket.SendTextAsync(new string('b', 300), CancellationToken.None);
        writes.SetResult();

        await Task.WhenAll(first, second).WaitAsync(Patience.Limit);
        var texts = ClientFrames(stream.Written()).Select(f => Encoding.UTF8.GetString(f.Payload)).Order().ToList();
        Assert.Equal([new string('a', 300), new string('b', 300)], texts);
    }

    [Fact]
    public async Task A_close_to_a_peer_that_stops_reading_returns_within_the_close_limit()
    {
        var time = new FakeTimeProvider();
        var stream = new ScriptedStream { WritesWait = new TaskCompletionSource().Task };
        var socket = new ControlWebSocket(stream, time: time);

        var close = socket.CloseAsync(1001, "");
        time.Advance(ControlWebSocket.CloseWriteLimit - TimeSpan.FromMilliseconds(1));
        Assert.False(close.IsCompleted);
        time.Advance(TimeSpan.FromMilliseconds(1));

        await close.WaitAsync(Patience.Limit);
        Assert.Empty(stream.Written());
    }

    [Fact]
    public async Task Disposing_the_socket_disposes_the_connection_once()
    {
        var stream = new ScriptedStream();
        var socket = new ControlWebSocket(stream);

        await socket.DisposeAsync().AsTask().WaitAsync(Patience.Limit);
        await socket.DisposeAsync().AsTask().WaitAsync(Patience.Limit);

        Assert.Equal(1, stream.Disposals);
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

    /// <summary>A right answer to the upgrade.</summary>
    private static HttpResponseMessage Upgrade(HttpRequestMessage request, Stream connection)
    {
        var response = new HttpResponseMessage(HttpStatusCode.SwitchingProtocols) { Content = new ConnectionContent(connection) };
        response.Headers.TryAddWithoutValidation("Upgrade", "websocket");
        response.Headers.TryAddWithoutValidation("Connection", "Upgrade");
        response.Headers.TryAddWithoutValidation("Sec-WebSocket-Accept", ControlWebSocketFactory.AcceptFor(request.Headers.GetValues("Sec-WebSocket-Key").Single()));
        return response;
    }

    private static HttpResponseMessage Refusal(int status, string body, params string[] retryAfter)
    {
        var response = new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(body) };
        foreach (var value in retryAfter) response.Headers.TryAddWithoutValidation("Retry-After", value);
        return response;
    }

    private static Task<IControlSocket> Connect(UpgradeHandler handler, string url = "wss://rpa.example.com/v1/machine", Dictionary<string, string>? headers = null,
        bool allowPlainLoopback = false) =>
        new ControlWebSocketFactory(handler) { AllowPlainLoopback = allowPlainLoopback }
            .ConnectAsync(new Uri(url), headers ?? new Dictionary<string, string>(), CancellationToken.None).WaitAsync(Patience.Limit);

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
        Assert.Equal(ControlReceive.OfText("{}"), await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
    }

    public static TheoryData<string, string> WrongUpgrades() => new()
    {
        { "no Sec-WebSocket-Accept", "Sec-WebSocket-Accept" },
        { "a wrong Sec-WebSocket-Accept", "Sec-WebSocket-Accept" },
        { "two Sec-WebSocket-Accept", "Sec-WebSocket-Accept" },
        { "a wrong Upgrade", "Upgrade" },
        { "no Upgrade", "Upgrade" },
        { "a wrong Connection", "Connection" },
        { "no Connection", "Connection" },
        { "a Sec-WebSocket-Extensions", "Sec-WebSocket-Extensions" },
        { "a Sec-WebSocket-Protocol", "Sec-WebSocket-Protocol" },
    };

    [Theory]
    [MemberData(nameof(WrongUpgrades))]
    public async Task An_upgrade_answer_that_breaks_one_rule_is_refused_by_that_rule(string answer, string rule)
    {
        var handler = new UpgradeHandler(r =>
        {
            var response = Upgrade(r, new ScriptedStream());
            var headers = response.Headers;
            switch (answer)
            {
                case "no Sec-WebSocket-Accept":
                    headers.Remove("Sec-WebSocket-Accept");
                    break;
                case "a wrong Sec-WebSocket-Accept":
                    headers.Remove("Sec-WebSocket-Accept");
                    headers.TryAddWithoutValidation("Sec-WebSocket-Accept", "dGhlIHNhbXBsZSBub25jZQ==");
                    break;
                case "two Sec-WebSocket-Accept":
                    headers.TryAddWithoutValidation("Sec-WebSocket-Accept", ControlWebSocketFactory.AcceptFor(r.Headers.GetValues("Sec-WebSocket-Key").Single()));
                    break;
                case "a wrong Upgrade":
                    headers.Remove("Upgrade");
                    headers.TryAddWithoutValidation("Upgrade", "h2c");
                    break;
                case "no Upgrade":
                    headers.Remove("Upgrade");
                    break;
                case "a wrong Connection":
                    headers.Remove("Connection");
                    headers.TryAddWithoutValidation("Connection", "keep-alive");
                    break;
                case "no Connection":
                    headers.Remove("Connection");
                    break;
                case "a Sec-WebSocket-Extensions":
                    headers.TryAddWithoutValidation("Sec-WebSocket-Extensions", "permessage-deflate");
                    break;
                case "a Sec-WebSocket-Protocol":
                    headers.TryAddWithoutValidation("Sec-WebSocket-Protocol", "rpa-control");
                    break;
                default:
                    throw new InvalidOperationException($"no such answer: {answer}");
            }
            return response;
        });

        var e = await Assert.ThrowsAsync<IOException>(() => Connect(handler));

        Assert.Equal($"the answer to the WebSocket upgrade is not valid: {rule}", e.Message);
    }

    [Fact]
    public async Task An_answer_other_than_101_is_a_refusal_even_with_the_upgrade_headers()
    {
        var empty = new ScriptedStream();
        empty.End();
        var handler = new UpgradeHandler(r =>
        {
            var response = Upgrade(r, empty);
            response.StatusCode = HttpStatusCode.OK;
            return response;
        });

        var e = await Assert.ThrowsAsync<ControlRefusedException>(() => Connect(handler));

        Assert.Equal(200, e.Status);
        Assert.Null(e.Code);
    }

    [Theory]
    [InlineData("http://rpa.example.com/v1/machine", false)]
    [InlineData("ws://rpa.example.com/v1/machine", false)]
    // Loopback, but plain HTTP is not allowed.
    [InlineData("http://127.0.0.1:8080/v1/machine", false)]
    // Allowed, but not to a loopback address.
    [InlineData("http://rpa.example.com/v1/machine", true)]
    [InlineData("http://localhost:8080/v1/machine", true)]
    [InlineData("ftp://rpa.example.com/v1/machine", true)]
    public async Task A_URL_other_than_https_or_wss_is_refused_before_anything_is_sent(string url, bool allowPlainLoopback)
    {
        var handler = new UpgradeHandler(r => Upgrade(r, new ScriptedStream()));

        await Assert.ThrowsAsync<ArgumentException>(() => Connect(handler, url, allowPlainLoopback: allowPlainLoopback));

        Assert.Null(handler.Request);
    }

    [Theory]
    [InlineData("CR", false)]
    [InlineData("LF", false)]
    [InlineData("NUL", false)]
    [InlineData("CR", true)]
    [InlineData("LF", true)]
    public async Task A_header_with_CR_LF_or_NUL_is_refused_without_its_value_in_the_message(string breaker, bool inName)
    {
        var character = breaker switch
        {
            "CR" => "\r",
            "LF" => "\n",
            _ => "\0",
        };
        var headers = inName
            ? new Dictionary<string, string> { [$"X-Rpa{character}Injected"] = "RPA-Signature id sig" }
            : new Dictionary<string, string> { ["Authorization"] = $"RPA-Signature id sig{character}X-Injected: 1" };
        var handler = new UpgradeHandler(r => Upgrade(r, new ScriptedStream()));

        var e = await Assert.ThrowsAsync<ArgumentException>(() => Connect(handler, headers: headers));

        Assert.DoesNotContain("RPA-Signature", e.Message);
        Assert.Null(handler.Request);
    }

    [Fact]
    public void The_default_handler_checks_certificates_takes_TLS_1_2_or_1_3_and_sends_no_credential_cookie_or_redirect()
    {
        using var handler = ControlWebSocketFactory.DefaultHandler();

        Assert.Null(handler.SslOptions.RemoteCertificateValidationCallback);
        Assert.Null(handler.SslOptions.ClientCertificates);
        Assert.Null(handler.SslOptions.LocalCertificateSelectionCallback);
        Assert.Equal(SslProtocols.Tls12 | SslProtocols.Tls13, handler.SslOptions.EnabledSslProtocols);
        Assert.False(handler.AllowAutoRedirect);
        Assert.False(handler.UseCookies);
        Assert.False(handler.PreAuthenticate);
        Assert.Null(handler.Credentials);
    }

    /// <summary>A server on loopback for one connection: reads the upgrade request, answers 101 and sends a first text
    /// frame in the same write, echoes one message, closes with 1000 and returns the close code the client answered.</summary>
    private static async Task<int> ServeOnceAsync(TcpListener listener)
    {
        using var client = await listener.AcceptTcpClientAsync();
        var stream = client.GetStream();
        var request = new List<byte>();
        var one = new byte[1];
        while (request.Count < 4 || request[^4] != '\r' || request[^3] != '\n' || request[^2] != '\r' || request[^1] != '\n')
        {
            if (await stream.ReadAsync(one) == 0) throw new IOException("the upgrade request ended early");
            request.Add(one[0]);
        }
        var key = Regex.Match(Encoding.ASCII.GetString(request.ToArray()), @"^Sec-WebSocket-Key: *(\S+)\s*$", RegexOptions.Multiline | RegexOptions.IgnoreCase).Groups[1].Value;
        var answer = Encoding.ASCII.GetBytes(
            $"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {ControlWebSocketFactory.AcceptFor(key)}\r\n\r\n");
        byte[] first = [.. answer, .. Frame(1, Text("{\"type\":\"challenge\"}"))];
        await stream.WriteAsync(first);

        var (opcode, payload) = await ReadClientFrameAsync(stream);
        await stream.WriteAsync(Frame(opcode, payload));
        await stream.WriteAsync(Frame(8, ClosePayload(1000)));
        var (closeOpcode, closePayload) = await ReadClientFrameAsync(stream);
        Assert.Equal(8, closeOpcode);
        return CloseOf(closePayload).Code;
    }

    /// <summary>One short frame from the client (a payload under 126 bytes), unmasked.</summary>
    private static async Task<(int Opcode, byte[] Payload)> ReadClientFrameAsync(Stream stream)
    {
        var header = new byte[2];
        await stream.ReadExactlyAsync(header);
        var length = header[1] & 0x7f;
        Assert.True(length < 126);
        var rest = new byte[4 + length];
        await stream.ReadExactlyAsync(rest);
        return Assert.Single(ClientFrames([.. header, .. rest]));
    }

    [Fact]
    public async Task The_real_handler_upgrades_and_keeps_frame_bytes_that_came_with_the_101()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try
        {
            var server = ServeOnceAsync(listener);
            using var handler = ControlWebSocketFactory.DefaultHandler();
            // A proxy set on the machine that runs the tests must not take the loopback connection.
            handler.UseProxy = false;
            var factory = new ControlWebSocketFactory(handler) { AllowPlainLoopback = true };
            var url = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/v1/machine");

            await using var socket = await factory.ConnectAsync(url, new Dictionary<string, string>(), CancellationToken.None).WaitAsync(Patience.Limit);

            Assert.Equal(ControlReceive.OfText("{\"type\":\"challenge\"}"), await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
            await socket.SendTextAsync("{\"type\":\"auth\"}", CancellationToken.None).WaitAsync(Patience.Limit);
            Assert.Equal(ControlReceive.OfText("{\"type\":\"auth\"}"), await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
            Assert.Equal(ControlReceive.Closed(1000, ""), await socket.ReceiveAsync(Limit, CancellationToken.None).WaitAsync(Patience.Limit));
            Assert.Equal(1000, await server.WaitAsync(Patience.Limit));
        }
        finally
        {
            listener.Stop();
        }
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
    public async Task A_refusal_body_over_64_KiB_is_not_read_as_an_error()
    {
        var body = "{\"error\":\"machine_revoked\",\"message\":\"" + new string('x', ControlProtocol.MaxRefusalBodyBytes) + "\"}";

        var e = await Assert.ThrowsAsync<ControlRefusedException>(() => Connect(new UpgradeHandler(_ => Refusal(410, body))));

        Assert.Null(e.Code);
    }

    [Fact]
    public async Task A_refusal_whose_body_breaks_off_is_no_answer()
    {
        var connection = new ScriptedStream();
        connection.Feed(Encoding.UTF8.GetBytes("{\"error\":\"machine_rev"));
        connection.Break(new IOException("the connection was reset"));

        var e = await Assert.ThrowsAsync<IOException>(() =>
            Connect(new UpgradeHandler(_ => new HttpResponseMessage(HttpStatusCode.Gone) { Content = new ConnectionContent(connection) })));

        Assert.Equal("the refusal ended before its body did", e.Message);
    }

    // Read as ControlReconnect.RetryAfterSeconds reads every Retry-After header (the shared reconnect fixtures hold the
    // rest of its cases).
    [Theory]
    [InlineData(new[] { "5" }, 5L)]
    [InlineData(new[] { "3600" }, 3600L)]
    [InlineData(new[] { "7200" }, 3600L)]
    [InlineData(new[] { "12345678901234567890" }, 3600L)]
    [InlineData(new[] { "0" }, 0L)]
    [InlineData(new[] { "-1" }, null)]
    [InlineData(new[] { "Wed, 21 Oct 2026 07:28:00 GMT" }, null)]
    [InlineData(new[] { "1.5" }, null)]
    [InlineData(new[] { "5", "6" }, null)]
    [InlineData(new[] { "5", "5" }, null)]
    public async Task A_refusal_carries_one_Retry_After_in_whole_seconds_up_to_3600(string[] values, long? seconds)
    {
        var e = await Assert.ThrowsAsync<ControlRefusedException>(() =>
            Connect(new UpgradeHandler(_ => Refusal(503, "{\"error\":\"not_leader\",\"message\":\"\"}", values))));

        Assert.Equal(seconds, e.RetryAfterSeconds);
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
