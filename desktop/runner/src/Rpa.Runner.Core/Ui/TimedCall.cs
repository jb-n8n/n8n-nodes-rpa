using System.Globalization;
using System.Runtime.ExceptionServices;
using Rpa.Runner.Core.Protocol;

namespace Rpa.Runner.Core.Ui;

/// <summary>
/// Runs a call that can block on another application on a thread of its own, with a time limit, one call at a time.
/// A clipboard read is one: reading text another application put there "on demand" waits for that application to
/// hand it over, with no limit of its own. Running out of time ends the request with a timeout that is not tried again
/// within it. The blocked thread cannot be stopped, so while it is still blocked the next call is refused at once
/// rather than starting another thread: blocked threads never pile up.
/// </summary>
public sealed class TimedCall
{
    /// <summary>How long a clipboard read may take.</summary>
    public static readonly TimeSpan ClipboardLimit = TimeSpan.FromSeconds(5);

    private readonly object _gate = new();
    private readonly string _name;
    private readonly TimeSpan _limit;
    private readonly bool _sta;
    private readonly string _timedOut;
    private readonly string _stillBlocked;
    private Thread? _last;

    /// <param name="name">The thread's name.</param>
    /// <param name="limit">How long one call may take.</param>
    /// <param name="sta">Run the call in a single-threaded apartment (Windows only; the clipboard needs one).</param>
    /// <param name="timedOut">The timeout's text when a call runs out of time.</param>
    /// <param name="stillBlocked">The timeout's text when a call is refused because the one before is still blocked.</param>
    public TimedCall(string name, TimeSpan limit, bool sta, string timedOut, string stillBlocked)
    {
        _name = name;
        _limit = limit;
        _sta = sta;
        _timedOut = timedOut;
        _stillBlocked = stillBlocked;
    }

    /// <summary>The clipboard read of clipboard.read, on an STA thread.</summary>
    public static TimedCall Clipboard(TimeSpan? limit = null)
    {
        var l = limit ?? ClipboardLimit;
        var seconds = l.TotalSeconds.ToString("0.###", CultureInfo.InvariantCulture);
        return new TimedCall("clipboard.read", l, sta: true,
            $"the application that owns the clipboard did not hand over its text within {seconds} seconds (clipboard.read); " +
            "check that the app the run started still responds",
            "an earlier clipboard read still waits for the application that owns the clipboard (clipboard.read); " +
            "it ends when that application answers or closes, and the end of the run closes it");
    }

    /// <summary>Threads started so far.</summary>
    public int ThreadsStarted { get; private set; }

    /// <summary>Whether the thread of the last call is still running (a call that ran out of time and is still blocked).</summary>
    public bool Busy
    {
        get { lock (_gate) return _last is { IsAlive: true }; }
    }

    /// <summary>Runs the call and returns its result; a failure inside it comes out as it is.</summary>
    /// <exception cref="RpcException">timeout: the call ran out of time, or the one before is still blocked.</exception>
    public T Run<T>(Func<T> call)
    {
        T result = default!;
        Exception? failure = null;
        Thread thread;
        lock (_gate)
        {
            if (_last is { IsAlive: true }) throw RpcErrors.Timeout(_stillBlocked);
            thread = new Thread(() =>
            {
                try { result = call(); }
                catch (Exception e) { failure = e; }
            })
            { IsBackground = true, Name = _name };
            if (_sta && OperatingSystem.IsWindows()) thread.SetApartmentState(ApartmentState.STA);
            _last = thread;
            ThreadsStarted++;
            thread.Start();
        }
        if (!thread.Join(_limit)) throw RpcErrors.Timeout(_timedOut);
        if (failure is not null) ExceptionDispatchInfo.Throw(failure);
        return result;
    }
}
