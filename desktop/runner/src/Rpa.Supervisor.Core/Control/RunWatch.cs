using System.Net.WebSockets;
using System.Text.Json;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// How long the runner may still hold a run after its data channel ended, from what the channel carried (the runner's
/// protocol, desktop/README.md, Protocol): run.begin takes the runner for its leaseMs; the lease is renewed whenever a
/// request for the run ends, and a request's answer comes when it ends, so the lease counts from the last message either
/// way; run.end frees the runner, or keeps it reserveMs for one other run id (a repair's proof). A channel that ends
/// without run.end (the worker died, RPA Control restarted, the network broke) leaves the runner held until its lease
/// runs out, and a heartbeat must not offer the machine meanwhile. The hold starts when run.begin goes to the runner, not
/// when it is answered, so a channel that drops while run.begin is under way still holds the machine. An error answer to
/// that run.begin (the runner refused it: busy, no usable desktop, a parameter) means no run began: the hold goes back to
/// what it was before it. A run.begin sent while another one waits for its answer stops that watch: both hold as sent,
/// so a hold is never shortened below a run the runner may have begun. Only a text message of at most MaxReadBytes is read each way (run.begin, run.end and the
/// runner's answer to run.begin are far smaller), and the runner's messages only while a run.begin waits for its answer;
/// nothing is changed, kept or logged.
/// </summary>
internal sealed class RunWatch(TimeProvider time)
{
    internal const int MaxReadBytes = 4096;
    // The runner's longest lease (run.begin's leaseMs) and reservation (run.end's reserveMs).
    internal const long MaxLeaseMs = 600_000;
    internal const long MaxReserveMs = 30_000;

    private readonly object _gate = new();
    private readonly Reader _toRunner = new();
    private readonly Reader _fromRunner = new();
    private long? _last;
    private TimeSpan _hold;
    private bool _named;
    // The id of the run.begin that waits for its answer (its JSON text), and the hold and LeaseNamed before it.
    private string? _beginId;
    private TimeSpan _holdBefore;
    private bool _namedBefore;

    /// <summary>A part of a message on its way to the runner.</summary>
    public void ToRunner(ReadOnlySpan<byte> data, WebSocketMessageType type, bool endOfMessage)
    {
        lock (_gate)
        {
            _last = time.GetTimestamp();
            if (_toRunner.Add(data, type, endOfMessage) is { } message) Read(message);
        }
    }

    /// <summary>A part of a message from the runner.</summary>
    public void FromRunner(ReadOnlySpan<byte> data, WebSocketMessageType type, bool endOfMessage)
    {
        lock (_gate)
        {
            _last = time.GetTimestamp();
            // A message is read only when its first part comes while a run.begin waits for its answer.
            if (_fromRunner.Add(data, type, endOfMessage, wanted: _beginId is not null) is { } message) ReadAnswer(message);
        }
    }

    /// <summary>Whether a run.begin named a lease: before that, nothing says how long the runner may hold a run.</summary>
    public bool LeaseNamed
    {
        get { lock (_gate) return _named; }
    }

    /// <summary>How long from now the runner may still hold the run this channel began, or keep the runner reserved;
    /// zero when the channel ended its run or began none.</summary>
    public TimeSpan Remaining
    {
        get
        {
            lock (_gate)
            {
                if (_last is not { } last) return TimeSpan.Zero;
                var left = _hold - time.GetElapsedTime(last);
                return left > TimeSpan.Zero ? left : TimeSpan.Zero;
            }
        }
    }

    // Under _gate. A request that does not parse, or names no method, changes nothing.
    private void Read(ReadOnlyMemory<byte> message)
    {
        try
        {
            using var document = JsonDocument.Parse(message, new JsonDocumentOptions { MaxDepth = 8 });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("method", out var method) || method.ValueKind != JsonValueKind.String)
                return;
            var parameters = root.TryGetProperty("params", out var p) && p.ValueKind == JsonValueKind.Object ? p : (JsonElement?)null;
            switch (method.GetString())
            {
                case "run.begin" when Milliseconds(parameters, "leaseMs", MaxLeaseMs) is { } lease:
                    if (_beginId is null)
                    {
                        _holdBefore = _hold;
                        _namedBefore = _named;
                        // A run.begin without an id gets no answer to wait for: it holds as sent.
                        _beginId = (root.TryGetProperty("id", out var id) && id.ValueKind is JsonValueKind.Number or JsonValueKind.String) ? id.GetRawText() : null;
                    }
                    else
                    {
                        // Another run.begin still waits for its answer, and the runner may accept that one: no answer
                        // is watched any more, so both hold as sent, until run.end or a run.begin with none waiting.
                        _beginId = null;
                    }
                    _hold = lease;
                    _named = true;
                    break;
                case "run.end":
                    _beginId = null;
                    _hold = Milliseconds(parameters, "reserveMs", MaxReserveMs) ?? TimeSpan.Zero;
                    break;
            }
        }
        catch (JsonException)
        {
        }
    }

    // Under _gate: a message from the runner while a run.begin waits for its answer. The answer to it (the same id)
    // ends the wait; an error answer puts the hold back as it was before that run.begin.
    private void ReadAnswer(ReadOnlyMemory<byte> message)
    {
        try
        {
            using var document = JsonDocument.Parse(message, new JsonDocumentOptions { MaxDepth = 8 });
            var root = document.RootElement;
            if (_beginId is null || root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("id", out var id)
                || id.ValueKind is not (JsonValueKind.Number or JsonValueKind.String) || id.GetRawText() != _beginId)
                return;
            _beginId = null;
            if (!root.TryGetProperty("error", out var error) || error.ValueKind != JsonValueKind.Object) return;
            _hold = _holdBefore;
            _named = _namedBefore;
        }
        catch (JsonException)
        {
        }
    }

    /// <summary>Gathers the parts of one message: the whole text message once its last part came, or null (a part
    /// before the last, a binary message, one larger than MaxReadBytes, or one not wanted at its first part, which is
    /// not read). The memory returned is valid until the next part.</summary>
    private sealed class Reader
    {
        private readonly byte[] _message = new byte[MaxReadBytes];
        private int _length;
        // The message under way is not read: binary, larger than MaxReadBytes, or not wanted.
        private bool _skipping;
        // A part of a message came and its last part has not.
        private bool _started;

        public ReadOnlyMemory<byte>? Add(ReadOnlySpan<byte> data, WebSocketMessageType type, bool endOfMessage, bool wanted = true)
        {
            if (!_started && !wanted) _skipping = true;
            _started = !endOfMessage;
            if (type != WebSocketMessageType.Text || _length + data.Length > MaxReadBytes) _skipping = true;
            if (!_skipping)
            {
                data.CopyTo(_message.AsSpan(_length));
                _length += data.Length;
            }
            if (!endOfMessage) return null;
            ReadOnlyMemory<byte>? whole = _skipping ? null : new ReadOnlyMemory<byte>(_message, 0, _length);
            _length = 0;
            _skipping = false;
            return whole;
        }
    }

    private static TimeSpan? Milliseconds(JsonElement? parameters, string name, long max) =>
        parameters is { } p && p.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt64(out var ms) && ms > 0
            ? TimeSpan.FromMilliseconds(Math.Min(ms, max))
            : null;
}
