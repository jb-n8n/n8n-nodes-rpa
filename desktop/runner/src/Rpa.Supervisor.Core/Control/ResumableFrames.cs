using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Unicode;

namespace Rpa.Supervisor.Core.Control;

// The resumable data channel of rpa-control/1 (docs/reference/rpa-control-protocol.md, Resumable data channel): the
// frames, the offer RPA Control makes in `open`, and the ack and replay bookkeeping of one side as a state machine. A
// codec only: no sockets and no timers. The connector's transport (keeping the runner's connection and the session
// through a drop, checking the secret of a resume) is built on top.
//
// Copies of this contract exist on purpose: this one (the RPA Supervisor, C#), the engine's
// (packages/engine/src/desktop/resumable.ts) and RPA Control's constants (images/control/protocol/resumable.mjs; RPA
// Control relays the frames without reading them). Each checks itself against images/control/protocol/fixtures/resume.
// A change goes to the document, the fixtures and all copies together. An error names the code and the first field
// that is wrong, never a value that was given (it could be the secret).

/// <summary>The names, frame layout and limits of the resumable data channel
/// (images/control/protocol/fixtures/resume/constants.json), its frame codec and the offer in <c>open</c>.</summary>
public static class ResumableFrames
{
    /// <summary>The feature token: a machine lists it in its heartbeat, a worker in X-RPA-Features, RPA Control in
    /// channelFeatures.</summary>
    public const string Feature = "resumable-channel";
    /// <summary>On the worker's connect request: the features the worker supports, comma separated.</summary>
    public const string FeaturesHeader = "X-RPA-Features";
    /// <summary>The query parameter of the worker leg that resumes a channel: resume=&lt;channel id&gt;.</summary>
    public const string ResumeQuery = "resume";
    public const string ChannelFeaturesField = "channelFeatures";
    public const string ChannelSecretField = "channelSecret";
    /// <summary>The channel secret is a secret of this kind. The RPA Supervisor never logs or prints it.</summary>
    public const string SecretKind = SecretKinds.ChannelSecret;

    public const byte DataKind = 1;
    public const byte AckKind = 2;
    public const byte ResumeKind = 3;
    public const byte ResumedKind = 4;
    public const byte NoResumeKind = 5;
    public const byte EndKind = 6;
    public const byte RefuseKind = 7;

    /// <summary>The first byte of every frame.</summary>
    public static readonly IReadOnlyDictionary<string, int> FrameKinds = new Dictionary<string, int>(StringComparer.Ordinal)
    {
        ["data"] = DataKind, ["ack"] = AckKind, ["resume"] = ResumeKind, ["resumed"] = ResumedKind,
        ["noresume"] = NoResumeKind, ["end"] = EndKind, ["refuse"] = RefuseKind,
    };

    public const int DataHeaderBytes = 10;
    public const int AckBytes = 5;
    public const int ResumeBytes = 55;
    public const int ResumedBytes = 5;

    /// <summary>The size of each frame (data: its header; refuse has a code of 1 to 64 bytes after its kind).</summary>
    public static readonly IReadOnlyDictionary<string, int> FrameBytes = new Dictionary<string, int>(StringComparer.Ordinal)
    {
        ["data"] = DataHeaderBytes, ["ack"] = AckBytes, ["resume"] = ResumeBytes, ["resumed"] = ResumedBytes, ["noresume"] = 1, ["end"] = 1,
    };

    /// <summary>The flags byte of a data frame: bit 0 says the message it carries is text (UTF-8).</summary>
    public const byte TextFlag = 1;

    /// <summary>A frame is one data channel message (ControlProtocol.MaxDataMessageBytes), its header included.</summary>
    public const int MaxFrameBytes = 75_497_472;
    /// <summary>Sequence numbers and acks are unsigned 32-bit; seq counts from 1.</summary>
    public const long MaxSeq = uint.MaxValue;
    /// <summary>What one side keeps until the other acknowledges it, file answers included; over it the channel gives
    /// up resume. The connector serves one channel and has no other budget.</summary>
    public const long MaxUnackedBytesPerChannel = 83_886_080;
    /// <summary>The engine's budget per process (not the connector's): kept frames plus bytes queued on its sockets.</summary>
    public const long EngineBudgetBytes = 268_435_456;
    /// <summary>Received and not yet acknowledged: from this many bytes an ack is due at once, and otherwise within
    /// AckDelayMs.</summary>
    public const int AckAfterBytes = 1_048_576;
    public const int AckDelayMs = 1_000;
    /// <summary>The window is the runner's hold on the run, not a time from the drop: the run's lease counted from the
    /// last message of the run delivered to the runner or answered by it, as RunWatch counts it (the machine decides).
    /// Before run.begin names a lease, the window ends this long after open (also the default lease through RPA
    /// Control).</summary>
    public const int DefaultResumeWindowMs = 60_000;
    /// <summary>The runner's longest lease (so the longest window), and the longest RPA Control keeps a dropped channel's
    /// record.</summary>
    public const int MaxResumeWindowMs = 600_000;
    /// <summary>The engine's resume attempts back off with full jitter between these.</summary>
    public const int ResumeBackoffInitialMs = 500;
    public const int ResumeBackoffMaxMs = 5_000;

    public const string ChannelUnknown = "channel_unknown";
    public const string ResumeRefused = "resume_refused";
    public const string ResumeLost = "resume_lost";
    /// <summary>A call the transport must not make (a bug, never a code on the wire).</summary>
    public const string InvalidState = "invalid_state";

    /// <summary>The error codes the feature adds. Frame: sent in a refuse frame on the channel itself.</summary>
    public static readonly IReadOnlyDictionary<string, (int? Http, int? Close, bool Frame, string Sender, string Worker)> Errors =
        new Dictionary<string, (int?, int?, bool, string, string)>(StringComparer.Ordinal)
        {
            [ChannelUnknown] = (404, 4440, false, "service", "stop"),
            [ResumeRefused] = (null, null, true, "machine", "stop"),
            [ResumeLost] = (null, null, true, "machine", "stop"),
        };

    private static ResumableChannelException Invalid(string field) => new(ControlErrors.InvalidMessage, field);

    // ---- frames

    /// <summary>Reads one binary WebSocket message of a resumable channel. A data frame's payload is a slice of the
    /// message (not a copy); a text payload is checked to be UTF-8.</summary>
    public static ResumableFrame Decode(ReadOnlyMemory<byte> message)
    {
        if (message.Length > MaxFrameBytes) throw new ResumableChannelException(ControlErrors.TooLarge, "$");
        if (message.Length == 0) throw Invalid("kind");
        var b = message.Span;
        void Exactly(int n)
        {
            if (message.Length != n) throw Invalid("length");
        }
        switch (b[0])
        {
            case DataKind:
            {
                if (b.Length < DataHeaderBytes) throw Invalid("length");
                var flags = b[1];
                if ((flags & ~TextFlag) != 0) throw Invalid("flags");
                var seq = BinaryPrimitives.ReadUInt32BigEndian(b[2..]);
                if (seq == 0) throw Invalid("seq");
                var ack = BinaryPrimitives.ReadUInt32BigEndian(b[6..]);
                var text = (flags & TextFlag) != 0;
                var payload = message[DataHeaderBytes..];
                if (text && !Utf8.IsValid(payload.Span)) throw Invalid("payload");
                return new DataFrame(seq, ack, text, payload);
            }
            case AckKind:
                Exactly(AckBytes);
                return new AckFrame(BinaryPrimitives.ReadUInt32BigEndian(b[1..]));
            case ResumedKind:
                Exactly(ResumedBytes);
                return new ResumedFrame(BinaryPrimitives.ReadUInt32BigEndian(b[1..]));
            case ResumeKind:
            {
                Exactly(ResumeBytes);
                var secret = Encoding.Latin1.GetString(b[5..]);
                if (!IsChannelSecret(secret)) throw Invalid("secret");
                return new ResumeFrame(BinaryPrimitives.ReadUInt32BigEndian(b[1..]), secret);
            }
            case NoResumeKind:
                Exactly(1);
                return new NoResumeFrame();
            case EndKind:
                Exactly(1);
                return new EndFrame();
            case RefuseKind:
            {
                var code = Encoding.Latin1.GetString(b[1..]);
                if (!ControlFormats.ErrorCode.IsMatch(code)) throw Invalid("code");
                return new RefuseFrame(code);
            }
            default:
                throw Invalid("kind");
        }
    }

    /// <summary>Writes a frame, as Decode gave it, back to its bytes.</summary>
    public static byte[] Encode(ResumableFrame frame) => frame switch
    {
        DataFrame d => EncodeData(d.Seq, d.Ack, d.Payload.Span, d.Text),
        AckFrame a => EncodeAck(a.Ack),
        ResumeFrame r => EncodeResume(r.LastReceived, r.Secret),
        ResumedFrame r => EncodeResumed(r.LastReceived),
        NoResumeFrame => EncodeNoResume(),
        EndFrame => EncodeEnd(),
        RefuseFrame r => EncodeRefuse(r.Code),
        _ => throw Invalid("kind"),
    };

    /// <summary>A data frame carrying a text message.</summary>
    public static byte[] EncodeData(long seq, long ack, string text)
    {
        CheckSeqAck(seq, ack);
        byte[] payload;
        try
        {
            payload = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true).GetBytes(text);
        }
        catch (EncoderFallbackException)
        {
            throw Invalid("payload");
        }
        return EncodeData(seq, ack, payload, text: true);
    }

    /// <summary>A data frame carrying a message as the bytes it came in (a text message's bytes are checked to be
    /// UTF-8), with one copy into the frame.</summary>
    public static byte[] EncodeData(long seq, long ack, ReadOnlySpan<byte> payload, bool text)
    {
        CheckSeqAck(seq, ack);
        if (text && !Utf8.IsValid(payload)) throw Invalid("payload");
        if ((long)DataHeaderBytes + payload.Length > MaxFrameBytes) throw new ResumableChannelException(ControlErrors.TooLarge, "payload");
        var frame = new byte[DataHeaderBytes + payload.Length];
        frame[0] = DataKind;
        frame[1] = text ? TextFlag : (byte)0;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(2), (uint)seq);
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(6), (uint)ack);
        payload.CopyTo(frame.AsSpan(DataHeaderBytes));
        return frame;
    }

    private static void CheckSeqAck(long seq, long ack)
    {
        if (seq < 1 || seq > MaxSeq) throw Invalid("seq");
        if (ack < 0 || ack > MaxSeq) throw Invalid("ack");
    }

    public static byte[] EncodeAck(long ack) => ack is < 0 or > MaxSeq ? throw Invalid("ack") : U32Frame(AckKind, ack);

    public static byte[] EncodeResumed(long lastReceived) =>
        lastReceived is < 0 or > MaxSeq ? throw Invalid("lastReceived") : U32Frame(ResumedKind, lastReceived);

    public static byte[] EncodeResume(long lastReceived, string? secret)
    {
        if (lastReceived is < 0 or > MaxSeq) throw Invalid("lastReceived");
        if (secret is null || !IsChannelSecret(secret)) throw Invalid("secret");
        var frame = new byte[ResumeBytes];
        frame[0] = ResumeKind;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(1), (uint)lastReceived);
        Encoding.Latin1.GetBytes(secret, frame.AsSpan(5));
        return frame;
    }

    public static byte[] EncodeNoResume() => [NoResumeKind];

    public static byte[] EncodeEnd() => [EndKind];

    public static byte[] EncodeRefuse(string? code)
    {
        if (code is null || !ControlFormats.ErrorCode.IsMatch(code)) throw Invalid("code");
        var frame = new byte[1 + code.Length];
        frame[0] = RefuseKind;
        Encoding.Latin1.GetBytes(code, frame.AsSpan(1));
        return frame;
    }

    private static byte[] U32Frame(byte kind, long value)
    {
        var frame = new byte[5];
        frame[0] = kind;
        BinaryPrimitives.WriteUInt32BigEndian(frame.AsSpan(1), (uint)value);
        return frame;
    }

    internal static bool IsChannelSecret(string s) => ControlSignatures.IsSecret(SecretKind, s);

    // ---- the offer in open (and ready)

    /// <summary>Reads channelFeatures and channelSecret from an <c>open</c> (or <c>ready</c>) message that has already
    /// parsed as rpa-control/1 says. Without channelFeatures the channel runs as version 1 describes. resume: the ready
    /// that answers a resume, which names the resumable channel and never carries the secret.</summary>
    public static ChannelOffer ParseChannelOffer(JsonObject message, bool resume)
    {
        var features = new List<string>();
        if (message.ContainsKey(ChannelFeaturesField))
        {
            if (message[ChannelFeaturesField] is not JsonArray list || list.Count > ControlProtocol.MaxFeatures) throw Invalid(ChannelFeaturesField);
            foreach (var item in list)
            {
                if (item is not JsonValue v || v.GetValueKind() != JsonValueKind.String || !ControlFormats.Feature.IsMatch(v.GetValue<string>()))
                {
                    throw Invalid(ChannelFeaturesField);
                }
                features.Add(v.GetValue<string>());
            }
        }
        var resumable = features.Contains(Feature, StringComparer.Ordinal);
        if (resume && !resumable) throw Invalid(ChannelFeaturesField);
        var hasSecret = message.ContainsKey(ChannelSecretField);
        if (resume || !resumable)
        {
            if (hasSecret) throw Invalid(ChannelSecretField);
            return new ChannelOffer(features, resumable, null);
        }
        if (message[ChannelSecretField] is not JsonValue s || s.GetValueKind() != JsonValueKind.String || !IsChannelSecret(s.GetValue<string>()))
        {
            throw Invalid(ChannelSecretField);
        }
        return new ChannelOffer(features, resumable, s.GetValue<string>());
    }

    /// <summary>Whether a resume's secret is the channel's, compared in constant time.</summary>
    public static bool SecretMatches(string expected, string given) =>
        CryptographicOperations.FixedTimeEquals(SHA256.HashData(Encoding.UTF8.GetBytes(expected)), SHA256.HashData(Encoding.UTF8.GetBytes(given)))
        && expected.Length == given.Length;
}

/// <summary>A refusal on a resumable channel: the code and the first field that is wrong, never a value. invalid_message
/// and too_large are rpa-control/1's; invalid_state is a call the transport must not make.</summary>
public sealed class ResumableChannelException : Exception
{
    public ResumableChannelException(string code, string field)
        : base($"{code}: {(field == "$" ? "the frame" : field)} is not valid on a resumable channel")
    {
        Code = code;
        Field = field;
    }

    public string Code { get; }
    public string Field { get; }
}

public abstract record ResumableFrame;

/// <summary>A data frame: one message of the channel, text (UTF-8) or binary, as it came.</summary>
public sealed record DataFrame(uint Seq, uint Ack, bool Text, ReadOnlyMemory<byte> Payload) : ResumableFrame;

public sealed record AckFrame(uint Ack) : ResumableFrame;

/// <summary>The worker's first frame on a resumed connection. The secret is not in what the record prints.</summary>
public sealed record ResumeFrame(uint LastReceived, string Secret) : ResumableFrame
{
    protected override bool PrintMembers(StringBuilder builder)
    {
        builder.Append("LastReceived = ").Append(LastReceived);
        return true;
    }
}

public sealed record ResumedFrame(uint LastReceived) : ResumableFrame;

public sealed record NoResumeFrame : ResumableFrame;

public sealed record EndFrame : ResumableFrame;

public sealed record RefuseFrame(string Code) : ResumableFrame;

/// <summary>What RPA Control says about a channel. The secret is not in what the record prints.</summary>
public sealed record ChannelOffer(IReadOnlyList<string> ChannelFeatures, bool Resumable, string? ChannelSecret)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("ChannelFeatures = [").Append(string.Join(", ", ChannelFeatures)).Append("], Resumable = ").Append(Resumable);
        return true;
    }
}

// ---- the window

/// <summary>Open: connected, frames flow. Disconnected: the connection dropped and the channel waits for a resume.
/// Resuming: the engine sent its resume and waits for resumed. Ended: no more frames, nothing kept.</summary>
public enum ResumePhase { Open, Disconnected, Resuming, Ended }

public enum ReceiveResult { Deliver, Duplicate }

/// <summary>Now: send an ack (or a data frame, which carries one) at once. Soon: within AckDelayMs.</summary>
public enum AckDue { None, Soon, Now }

public sealed record SendResult(long Seq, long Ack, bool NoResume);

public sealed record ReplayResult(IReadOnlyList<long> Replay, long ReplayBytes);

public sealed record ResumeResult(long LastReceived, IReadOnlyList<long> Replay, long ReplayBytes);

public sealed record ResumableWindowState(
    ResumePhase Phase, bool Resumable, long LastSent, long PeerAcked, long LastReceived, int RetainedFrames, long RetainedBytes, long PendingAckBytes);

/// <summary>One side's bookkeeping of a resumable channel: the seq it gives each data frame it sends, what it keeps until
/// the peer acknowledges it, what it received, when an ack is due, and what to send again after a resume. Sizes are the
/// frames' sizes in bytes; the item is whatever the transport keeps to send a frame again (its bytes, say).
///
/// The machine is constructed with the channel secret: Drop() when its data channel closes or breaks without an end;
/// Resume() on the engine's resume frame checks the secret and gives lastReceived for the resumed frame and the frames to
/// send again. The engine: Drop(), then Reconnect() for its resume frame, then Resumed() on the machine's answer. A
/// refused Resume changes nothing; any other refusal ends the window.</summary>
public sealed class ResumableWindow<T>
{
    private readonly long _cap;
    private readonly string? _secret;
    private readonly List<(long Seq, long Bytes, T? Item)> _kept = [];
    private ResumePhase _phase = ResumePhase.Open;
    private bool _resumable = true;
    private long _lastSent;
    private long _peerAcked;
    private long _lastReceived;
    private long _keptBytes;
    private long _pendingAckBytes;
    private bool _ackNow;

    public ResumableWindow(long? cap = null, string? secret = null)
    {
        _cap = cap ?? ResumableFrames.MaxUnackedBytesPerChannel;
        if (_cap < 0) throw Misuse("cap");
        if (secret is not null && !ResumableFrames.IsChannelSecret(secret)) throw new ResumableChannelException(ControlErrors.InvalidMessage, "secret");
        _secret = secret;
    }

    private static ResumableChannelException Misuse(string op) => new(ResumableFrames.InvalidState, op);

    /// <summary>Gives the next data frame its seq and the ack to carry; keeps it for resume unless that goes over the cap
    /// (NoResume: send a noresume frame before this one).</summary>
    public SendResult Send(long bytes, T? item = default)
    {
        if (_phase == ResumePhase.Ended) throw Misuse("send");
        CheckBytes(bytes, "send");
        if (_lastSent >= ResumableFrames.MaxSeq)
        {
            // About 4.3 billion frames on one channel: no run lives that long, but the count must not wrap.
            EndWindow();
            throw new ResumableChannelException(ControlErrors.TooLarge, "seq");
        }
        var seq = ++_lastSent;
        var ack = _lastReceived;
        _pendingAckBytes = 0;
        _ackNow = false;
        if (!_resumable) return new SendResult(seq, ack, false);
        if (_keptBytes + bytes > _cap)
        {
            DropKept();
            _resumable = false;
            // Over the cap while not connected: what was kept is gone, so the channel cannot go on.
            if (_phase != ResumePhase.Open) EndWindow();
            return new SendResult(seq, ack, true);
        }
        _kept.Add((seq, bytes, item));
        _keptBytes += bytes;
        return new SendResult(seq, ack, false);
    }

    /// <summary>A data frame arrived: deliver it, or drop it as a duplicate. Its ack releases what it names.</summary>
    public ReceiveResult Receive(long seq, long ack, long bytes)
    {
        if (_phase != ResumePhase.Open) throw Misuse("receive");
        CheckBytes(bytes, "receive");
        if (seq < 1 || seq > ResumableFrames.MaxSeq || seq > _lastReceived + 1) throw Fail("seq");
        if (ack < 0 || ack > _lastSent) throw Fail("ack");
        Release(ack);
        if (seq <= _lastReceived)
        {
            _ackNow = true;
            return ReceiveResult.Duplicate;
        }
        _lastReceived = seq;
        _pendingAckBytes += bytes;
        return ReceiveResult.Deliver;
    }

    /// <summary>An ack frame arrived; returns the bytes it released. A lower ack than one already had is stale.</summary>
    public long Ack(long ack)
    {
        if (_phase != ResumePhase.Open) throw Misuse("ack");
        if (ack < 0 || ack > _lastSent) throw Fail("ack");
        return Release(ack);
    }

    public AckDue AckDue()
    {
        if (_phase == ResumePhase.Ended) return Control.AckDue.None;
        if (_ackNow || _pendingAckBytes >= ResumableFrames.AckAfterBytes) return Control.AckDue.Now;
        return _pendingAckBytes > 0 ? Control.AckDue.Soon : Control.AckDue.None;
    }

    /// <summary>The value of an ack frame about to be sent.</summary>
    public long TakeAck()
    {
        if (_phase == ResumePhase.Ended) throw Misuse("takeAck");
        _pendingAckBytes = 0;
        _ackNow = false;
        return _lastReceived;
    }

    /// <summary>The connection closed or broke without an end. False when the channel cannot resume (and has ended).</summary>
    public bool Drop()
    {
        if (_phase == ResumePhase.Ended) return false;
        if (!_resumable)
        {
            EndWindow();
            return false;
        }
        _phase = ResumePhase.Disconnected;
        return true;
    }

    /// <summary>The engine: a new connection for the resume. Returns lastReceived for its resume frame.</summary>
    public long Reconnect()
    {
        if (_phase != ResumePhase.Disconnected) throw Misuse("reconnect");
        _phase = ResumePhase.Resuming;
        _pendingAckBytes = 0;
        _ackNow = false;
        return _lastReceived;
    }

    /// <summary>The engine: the machine's resumed frame. Returns the seqs to send again, in order.</summary>
    public ReplayResult Resumed(long lastReceived)
    {
        if (_phase == ResumePhase.Open) throw Fail("kind");
        if (_phase != ResumePhase.Resuming) throw Misuse("resumed");
        if (lastReceived < 0 || lastReceived > _lastSent || lastReceived < _peerAcked) throw Fail("lastReceived");
        Release(lastReceived);
        _phase = ResumePhase.Open;
        return new ReplayResult(_kept.Select(k => k.Seq).ToArray(), _keptBytes);
    }

    /// <summary>The machine: the engine's resume frame on a new connection. The secret is checked first; a refusal
    /// changes nothing (the connection it came on is refused, an older one is kept). On success the new connection
    /// replaces the old one: send resumed with LastReceived, then the frames of Replay.</summary>
    public ResumeResult Resume(long lastReceived, string secret)
    {
        if (_secret is null) throw Misuse("resume");
        if (!ResumableFrames.SecretMatches(_secret, secret)) throw new ResumableChannelException(ResumableFrames.ResumeRefused, "secret");
        if (_phase == ResumePhase.Ended || !_resumable) throw new ResumableChannelException(ResumableFrames.ResumeLost, "$");
        if (_phase == ResumePhase.Resuming) throw Misuse("resume");
        if (lastReceived < 0 || lastReceived > _lastSent || lastReceived < _peerAcked) throw new ResumableChannelException(ControlErrors.InvalidMessage, "lastReceived");
        Release(lastReceived);
        _phase = ResumePhase.Open;
        _pendingAckBytes = 0;
        _ackNow = false;
        return new ResumeResult(_lastReceived, _kept.Select(k => k.Seq).ToArray(), _keptBytes);
    }

    /// <summary>This side gives up resume. Returns whether to tell the peer (noresume).</summary>
    public bool GiveUp()
    {
        if (_phase == ResumePhase.Ended) return false;
        var was = _resumable;
        DropKept();
        _resumable = false;
        if (_phase != ResumePhase.Open) EndWindow();
        return was;
    }

    /// <summary>The peer's noresume frame: it keeps nothing for resume, so neither does this side. Returns the bytes
    /// released.</summary>
    public long PeerGaveUp()
    {
        if (_phase != ResumePhase.Open) throw Misuse("noresume");
        var released = _keptBytes;
        DropKept();
        _resumable = false;
        return released;
    }

    /// <summary>The channel ended (an end or refuse frame either way, or the window passed): nothing is kept.</summary>
    public void End() => EndWindow();

    /// <summary>What the transport kept with a frame, while it is kept.</summary>
    public T? Kept(long seq)
    {
        foreach (var k in _kept)
        {
            if (k.Seq == seq) return k.Item;
        }
        return default;
    }

    public ResumableWindowState State =>
        new(_phase, _resumable, _lastSent, _peerAcked, _lastReceived, _kept.Count, _keptBytes, _pendingAckBytes);

    public override string ToString() => State.ToString();

    private static void CheckBytes(long bytes, string op)
    {
        if (bytes < 0 || bytes > ResumableFrames.MaxFrameBytes) throw Misuse(op);
    }

    private long Release(long ack)
    {
        if (ack <= _peerAcked) return 0;
        _peerAcked = ack;
        long released = 0;
        var n = 0;
        while (n < _kept.Count && _kept[n].Seq <= ack) released += _kept[n++].Bytes;
        _kept.RemoveRange(0, n);
        _keptBytes -= released;
        return released;
    }

    private void DropKept()
    {
        _kept.Clear();
        _keptBytes = 0;
    }

    private void EndWindow()
    {
        _phase = ResumePhase.Ended;
        _resumable = false;
        DropKept();
        _pendingAckBytes = 0;
        _ackNow = false;
    }

    /// <summary>A frame that breaks the rules: the channel ends.</summary>
    private ResumableChannelException Fail(string field)
    {
        EndWindow();
        return new ResumableChannelException(ControlErrors.InvalidMessage, field);
    }
}
