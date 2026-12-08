using Rpa.Runner.Core.Policy;
using Rpa.Runner.Core.Protocol;

namespace Rpa.Runner.Core.Ui;

/// <summary>
/// One UI element (or top-level window) as the runner sees it. Implemented over UI Automation on Windows and by a
/// fake in the tests. Property reads may cross process boundaries, so callers read only what they need.
/// </summary>
public interface IUiNode
{
    /// <summary>Identity for de-duplication within one call (UI Automation's runtime id).</summary>
    string Id { get; }

    string ControlType { get; }
    string Name { get; }
    string AutomationId { get; }
    string ClassName { get; }
    bool IsEnabled { get; }
    bool IsOffscreen { get; }
    bool IsPassword { get; }

    /// <summary>Whether the element opens a submenu or a drop-down rather than running a command: UI Automation's
    /// ExpandCollapse pattern, in a state other than LeafNode. False when it has none or it cannot be read.</summary>
    bool Expandable { get; }

    /// <summary>The id of the process that owns the element.</summary>
    int ProcessId { get; }

    /// <summary>The value (UI Automation ValuePattern), or null when the element has none.</summary>
    string? Value { get; }

    /// <summary>The bounding rectangle on the screen (physical pixels; empty when nothing of it is shown), or null when it
    /// cannot be read.</summary>
    PixelRect? Bounds { get; }

    /// <summary>
    /// Texts the element may show beyond Name and Value: its TextPattern document text and its LegacyIAccessible name and
    /// value, where it has them. Null when it has such content that cannot be read (or is too long to read whole), its
    /// Value included: an element whose ValuePattern is supported but whose value cannot be read answers null here
    /// (Value itself answers null too, which alone would look like no value).
    /// </summary>
    IReadOnlyList<string>? OtherTexts { get; }

    /// <summary>Every descendant in UI Automation's raw view (not only control elements), in document order. Throws
    /// ElementGoneException when the element cannot be read.</summary>
    IReadOnlyList<IUiNode> RawDescendants();

    IReadOnlyList<IUiNode> GetChildren();

    IUiNode? GetParent();

    /// <summary>
    /// All descendants (not the node itself) matching the condition's properties (its <c>Index</c> is ignored here),
    /// in document order. Implementations may search natively; the default walks <see cref="GetChildren"/>.
    /// </summary>
    IReadOnlyList<IUiNode> FindDescendants(Cond cond);
}

/// <summary>Session health as Windows reports it.</summary>
public sealed record SessionState(bool Interactive, bool Locked, bool InputDesktopReachable)
{
    public bool Usable => Interactive && !Locked && InputDesktopReachable;

    public string Problem() =>
        !Interactive ? "the runner's session is not interactive"
        : Locked ? "the workstation is locked"
        : !InputDesktopReachable ? "the input desktop is unreachable (session disconnected or a secure desktop is shown)"
        : "none";
}

/// <summary>Called by the driver on the element that would really receive mouse or keyboard input, before sending it.
/// Throws <see cref="RpcException"/> to refuse.</summary>
public delegate void InputGuard(IUiNode receiver);

/// <summary>One action for the driver to perform on a resolved element. <paramref name="Note"/> takes a fixed sentence
/// for the runner's log line of the action (how a password fill was confirmed); never a value.</summary>
public sealed record UiOperation(
    IUiNode Element,
    IUiNode Window,
    ActionKind Action,
    string? Text,
    KeyChord? Key,
    TimeSpan Timeout,
    InputGuard Guard,
    Action<string>? Note = null);

/// <summary>The desktop: windows, focus, input and capture. Windows implements it over FlaUI (UIA3).</summary>
public interface IDesktop
{
    SessionState GetSessionState();

    /// <summary>Top-level windows of every process, front to back.</summary>
    IReadOnlyList<IUiNode> GetTopLevelWindows();

    /// <summary>The foreground window, or null when there is none.</summary>
    IUiNode? GetForegroundWindow();

    /// <summary>The element with the keyboard focus, or null.</summary>
    IUiNode? GetFocusedElement();

    /// <summary>The top-level window that contains the element.</summary>
    IUiNode? GetTopLevelWindowOf(IUiNode element);

    /// <summary>The window that owns a top-level window (Win32 GW_OWNER), or null when it has none or it cannot be told.</summary>
    IUiNode? GetOwnerWindow(IUiNode window);

    /// <summary>Brings a top-level window to the foreground; true when it is the foreground window afterwards.</summary>
    bool BringToForeground(IUiNode window);

    /// <summary>Performs the operation; returns text for <c>read</c>, else null.</summary>
    string? Perform(UiOperation op);

    /// <summary>
    /// One top-level window's own pixels (not what overlaps it) and the processes of its child windows, for AI repair's
    /// masked picture (RepairPicture). Null when the window is minimized or has no size. Throws ElementGoneException when
    /// it went away.
    /// </summary>
    WindowCapture? CaptureWindow(IUiNode window);

    /// <summary>A top-level window's rectangle as the capture reads it (GetWindowRect), or null when it cannot be read.</summary>
    PixelRect? GetWindowRect(IUiNode window);

    /// <summary>The rectangle of an element's own native window (GetWindowRect of its NativeWindowHandle), or null when
    /// it has none: checked against UI Automation's rectangle before a box is trusted.</summary>
    PixelRect? GetNativeRect(IUiNode element);

    /// <summary>
    /// The clipboard's sequence number (GetClipboardSequenceNumber): it changes every time the clipboard's content
    /// changes. 0 when the runner cannot see the clipboard.
    /// </summary>
    uint GetClipboardSequenceNumber();

    /// <summary>
    /// Opens the clipboard and, while it is open, calls <paramref name="check"/> with the process that owns it (the
    /// process of its owner window, null when no window owns it) and its sequence number. <paramref name="check"/>
    /// throws to refuse; then no text is read. Otherwise returns the clipboard's Unicode text, at most
    /// <paramref name="maxChars"/> + 1 characters (so the caller can tell longer text), or null when it holds no text.
    /// Throws <see cref="RetryableActionException"/> while another application holds the clipboard open, and a timeout
    /// (<see cref="TimedCall"/>, not retried) when the read takes too long or an earlier one is still blocked. Callers
    /// never log the text.
    /// </summary>
    string? ReadClipboardText(int maxChars, Action<ClipboardState> check);

    /// <summary>
    /// Empties the clipboard of the runner's session (every format, not only text), so nothing one run copied is there
    /// for the next. True when it was emptied; false when another application held the clipboard open the whole time.
    /// Throws a timeout (<see cref="TimedCall"/>) when emptying it takes too long.
    /// </summary>
    bool ClearClipboard();

    /// <summary>
    /// The element as a grid whose rows a table read can take (<see cref="GridReader"/>): UI Automation's Grid pattern,
    /// read and scrolled through patterns only. Null when the element has no such pattern.
    /// </summary>
    IUiGrid? OpenGrid(IUiNode element);
}

/// <summary>Who owns the clipboard and its sequence number, read while the clipboard is open.</summary>
/// <param name="OwnerProcessId">The process of the clipboard's owner window; null when no window owns it.</param>
/// <param name="SequenceNumber">GetClipboardSequenceNumber at that moment.</param>
public readonly record struct ClipboardState(int? OwnerProcessId, uint SequenceNumber);

/// <summary>Starts, inspects and stops processes. The default implementation uses System.Diagnostics.Process.</summary>
public interface IProcessHost
{
    /// <summary>Starts the executable (no shell) and returns its process id.</summary>
    int Start(string exePath, IReadOnlyList<string> args);

    /// <summary>The executable's file name ("ErpDemo.exe"), or null when the process is gone.</summary>
    string? GetExeName(int pid);

    /// <summary>The executable's full path, or null when the process is gone or cannot be inspected.</summary>
    string? GetExePath(int pid);

    /// <summary>The parent process id, or null when unknown.</summary>
    int? GetParentPid(int pid);

    /// <summary>
    /// True when the process descends from one of the roots (processes this host started). Windows answers from the
    /// job object each launched process was placed in; elsewhere parent links count only when the parent started
    /// before the child, so a reused process id cannot pose as a parent, and a root counts only while its id still
    /// belongs to the process this host started (<see cref="IsLaunched"/>).
    /// </summary>
    bool IsDescendantOf(int pid, IReadOnlyCollection<int> roots);

    /// <summary>
    /// True while the id belongs to the process this host started with it: false once that process has ended (another
    /// process may get the id), when its start cannot be read, and for a process this host did not start.
    /// </summary>
    bool IsLaunched(int pid);

    /// <summary>
    /// Asks the process to close the way a person closing its windows would (a close request to its top-level
    /// windows). Never types, clicks or answers a question the app asks. Returns at once and does not wait.
    /// </summary>
    void RequestClose(int pid);

    /// <summary>True when the process has ended, or is not one this host started.</summary>
    bool HasExited(int pid);

    /// <summary>Kills the process and its descendants; ignores processes that already exited.</summary>
    void KillTree(int pid);
}

/// <summary>
/// Fail-closed choice of the element that will receive keyboard input. Drivers call it right before typing or sending
/// a key, with what the window manager reports (independent of a busy UI Automation provider) and what UI Automation
/// reports; anything unknown or inconsistent is a retryable failure, never a guess.
/// </summary>
public static class KeyboardFocusCheck
{
    /// <param name="foregroundKnown">The window manager reports a foreground window.</param>
    /// <param name="foregroundIsExpected">That foreground window is the run window the element lives in.</param>
    /// <param name="focusPid">The process owning the window with the keyboard focus (window manager).</param>
    /// <param name="focused">The element UI Automation reports as focused, or null when it cannot tell.</param>
    public static IUiNode Receiver(bool foregroundKnown, bool foregroundIsExpected, int focusPid, IUiNode? focused)
    {
        if (!foregroundKnown) throw new RetryableActionException("cannot tell which window has the keyboard focus");
        if (!foregroundIsExpected) throw new RetryableActionException("the run's window does not have the keyboard focus");
        if (focused is null) throw new RetryableActionException("cannot tell which element has the keyboard focus");
        if (focused.ProcessId != focusPid) throw new RetryableActionException("the keyboard focus moved while checking it");
        return focused;
    }
}
