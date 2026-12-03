using System.Net.WebSockets;
using System.Text.Json;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// How long the runner may still hold a run after its data channel ended, from what the channel carried (the runner's
/// protocol, desktop/README.md, Protocol): run.begin takes the runner for its leaseMs; the lease is renewed whenever a
/// request for the run ends, and a request's answer comes when it ends, so the lease counts from the last message either
/// way; run.end frees the runner, or keeps it reserveMs for one other run id (a repair's proof). A channel that ends
/// without run.end (the worker died, RPA Control restarted, the network broke) leaves the runner held until its lease
/// runs out, and a heartbeat must not offer the machine meanwhile. Only a text message to the runner of at most
/// MaxReadBytes is read (run.begin and run.end are far smaller); nothing is changed, kept or logged.
/// </summary>
internal sealed class RunWatch(TimeProvider time)
{
    internal const int MaxReadBytes = 4096;
    // The runner's longest lease (run.begin's leaseMs) and reservation (run.end's reserveMs).
    internal const long MaxLeaseMs = 600_000;
    internal const long MaxReserveMs = 30_000;

    private readonly object _gate = new();
    private readonly byte[] _message = new byte[MaxReadBytes];
    private int _length;
    // The message under way is not read: binary, or larger than MaxReadBytes.
    private bool _skipping;
    private long? _last;
    private TimeSpan _hold;
    private bool _named;

    /// <summary>A part of a message on its way to the runner.</summary>
    public void ToRunner(ReadOnlySpan<byte> data, WebSocketMessageType type, bool endOfMessage)
    {
        lock (_gate)
        {
            _last = time.GetTimestamp();
            if (type != WebSocketMessageType.Text || _length + data.Length > MaxReadBytes) _skipping = true;
            if (!_skipping)
            {
                data.CopyTo(_message.AsSpan(_length));
                _length += data.Length;
            }
            if (!endOfMessage) return;
            if (!_skipping) Read(_message.AsMemory(0, _length));
            _length = 0;
            _skipping = false;
        }
    }

    /// <summary>A part of a message from the runner.</summary>
    public void FromRunner()
    {
        lock (_gate) _last = time.GetTimestamp();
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
                    _hold = lease;
                    _named = true;
                    break;
                case "run.end":
                    _hold = Milliseconds(parameters, "reserveMs", MaxReserveMs) ?? TimeSpan.Zero;
                    break;
            }
        }
        catch (JsonException)
        {
        }
    }

    private static TimeSpan? Milliseconds(JsonElement? parameters, string name, long max) =>
        parameters is { } p && p.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt64(out var ms) && ms > 0
            ? TimeSpan.FromMilliseconds(Math.Min(ms, max))
            : null;
}
