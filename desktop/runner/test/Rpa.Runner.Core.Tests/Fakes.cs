using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Core.Tests;

/// <summary>An element of the fake UI tree.</summary>
public sealed class FakeNode : IUiNode
{
    private static int _next;
    private readonly List<FakeNode> _children = [];

    public FakeNode(string controlType, string name = "", string automationId = "", int pid = 0)
    {
        _controlType = controlType;
        Name = name;
        AutomationId = automationId;
        ProcessId = pid;
        Id = "fake-" + Interlocked.Increment(ref _next);
    }

    public string Id { get; }
    private string _controlType;

    /// <summary>When set, reading the control type, class or offscreen state throws ElementGoneException.</summary>
    public bool Gone { get; set; }

    /// <summary>The Win32 owner window (a popup menu's or dialog's owner).</summary>
    public FakeNode? Owner { get; set; }

    /// <summary>When set, searching its subtree throws ElementGoneException (as the Windows driver's HwndNode does: a
    /// window UI Automation could not wrap).</summary>
    public bool Unreadable { get; set; }

    public string ControlType { get => Gone ? throw new ElementGoneException("gone") : _controlType; set => _controlType = value; }
    public string Name { get; set; }
    public string AutomationId { get; set; }
    private string _className = "";
    public string ClassName { get => Gone ? throw new ElementGoneException("gone") : _className; set => _className = value; }
    public bool IsEnabled { get; set; } = true;
    private bool _offscreen;
    public bool IsOffscreen { get => Gone ? throw new ElementGoneException("gone") : _offscreen; set => _offscreen = value; }
    public bool IsPassword { get; set; }
    public bool Expandable { get; set; }
    public int ProcessId { get; set; }
    private string? _value;
    public string? Value { get { ValueReads++; return _value; } set => _value = value; }
    /// <summary>How often <see cref="Value"/> and <see cref="OtherTexts"/> were read (a password field's must not be).</summary>
    public int ValueReads { get; set; }
    public int OtherTextsReads { get; set; }

    /// <summary>The bounding rectangle; null: it cannot be read. When <see cref="Gone"/>, reading it throws.</summary>
    private PixelRect? _bounds;
    public PixelRect? Bounds { get => Gone ? throw new ElementGoneException("gone") : _bounds; set => _bounds = value; }
    /// <summary>Document text and accessible name or value; null: content that cannot be read.</summary>
    private IReadOnlyList<string>? _otherTexts = [];
    public IReadOnlyList<string>? OtherTexts { get { OtherTextsReads++; return _otherTexts; } set => _otherTexts = value; }

    public IReadOnlyList<IUiNode> RawDescendants() => Unreadable ? throw new ElementGoneException("unreadable") : TargetResolver.WalkFind(this, Cond.Any);
    public FakeNode? Parent { get; private set; }

    public FakeNode Add(FakeNode child)
    {
        child.Parent = this;
        child.Inherit(ProcessId);
        lock (_children) _children.Add(child);
        return this;
    }

    public FakeNode Child(string controlType, string name = "", string automationId = "", Action<FakeNode>? configure = null)
    {
        var c = new FakeNode(controlType, name, automationId, ProcessId);
        configure?.Invoke(c);
        Add(c);
        return this;
    }

    public FakeNode Find(string automationIdOrName) =>
        TargetResolver.WalkFind(this, new Cond(null, automationIdOrName, null, null, null)).Cast<FakeNode>().FirstOrDefault()
        ?? TargetResolver.WalkFind(this, new Cond(null, null, automationIdOrName, null, null)).Cast<FakeNode>().First();

    // A subtree built before it was attached takes its new parent's process.
    private void Inherit(int pid)
    {
        if (ProcessId != 0 || pid == 0) return;
        ProcessId = pid;
        lock (_children) foreach (var c in _children) c.Inherit(pid);
    }

    public IReadOnlyList<IUiNode> GetChildren()
    {
        lock (_children) return _children.ToArray();
    }
    public IUiNode? GetParent() => Parent;
    public IReadOnlyList<IUiNode> FindDescendants(Cond cond) => Unreadable ? throw new ElementGoneException("unreadable") : TargetResolver.WalkFind(this, cond);
    public override string ToString() => $"{ControlType} {AutomationId} {Name}";
}

/// <summary>A scripted desktop: windows front to back, a foreground window, and a log of performed operations.</summary>
public sealed class FakeDesktop : IDesktop
{
    public List<FakeNode> Windows { get; } = [];
    public FakeNode? Foreground { get; set; }
    public FakeNode? Focused { get; set; }
    public SessionState Session { get; set; } = new(true, false, true);
    public List<UiOperation> Performed { get; } = [];
    public bool CanBringToFront { get; set; } = true;

    /// <summary>When set, Perform calls the guard with this element (as if the mouse landed on it).</summary>
    public FakeNode? InputReceiver { get; set; }

    public Func<UiOperation, string?>? OnPerform { get; set; }

    /// <summary>Runs at the start of Perform, before any input guard (for example to close a menu right before the key).</summary>
    public Action<UiOperation>? BeforeInput { get; set; }

    public IUiNode? GetOwnerWindow(IUiNode window) => ((FakeNode)window).Owner;

    /// <summary>Runs at every look at the top-level windows (each attempt of the resolver looks once per candidate).</summary>
    public Action? OnLook { get; set; }

    public SessionState GetSessionState() => Session;

    public IReadOnlyList<IUiNode> GetTopLevelWindows()
    {
        OnLook?.Invoke();
        return Windows;
    }
    public IUiNode? GetForegroundWindow() => Foreground;
    public IUiNode? GetFocusedElement() => Focused;

    public IUiNode? GetTopLevelWindowOf(IUiNode element)
    {
        IUiNode? cur = element;
        while (cur?.GetParent() is { } p) cur = p;
        return cur;
    }

    public bool BringToForeground(IUiNode window)
    {
        if (CanBringToFront) Foreground = (FakeNode)window;
        return CanBringToFront;
    }

    /// <summary>Simulates UI Automation not knowing the focused element when the driver types or sends a key.</summary>
    public bool FocusUnknown { get; set; }

    public string? Perform(UiOperation op)
    {
        BeforeInput?.Invoke(op);
        // As the Windows driver: a disabled element takes no input, only a read or a focus.
        if (op.Action is not (ActionKind.Read or ActionKind.Focus) && !op.Element.IsEnabled) throw RetryableActionException.Disabled();
        if (op.Action is ActionKind.Type or ActionKind.Key)
        {
            // As the Windows driver does right before keyboard input: first the window manager's focus window (a bare
            // window handle, not the UI Automation element), then the focused element.
            op.Guard(new FakeNode("Window", "", "", (InputReceiver ?? op.Element).ProcessId));
            // The operation's window must be the foreground window.
            var expected = Foreground is null || Foreground.Id == op.Window.Id;
            var receiver = KeyboardFocusCheck.Receiver(true, expected, op.Element.ProcessId, FocusUnknown ? null : InputReceiver ?? op.Element);
            op.Guard(receiver);
        }
        else if (InputReceiver is not null) op.Guard(InputReceiver);
        Performed.Add(op);
        if (OnPerform is not null) return OnPerform(op);
        return op.Action == ActionKind.Read ? (op.Element.Value ?? op.Element.Name) : null;
    }

    /// <summary>
    /// Window captures for AI repair's picture. Without an entry, a window with <see cref="FakeNode.Bounds"/> is drawn in
    /// <see cref="WindowColor"/> (one solid color per window, so a test can tell whose pixels a spot shows), and a window
    /// without bounds is not drawn (as a minimized one).
    /// </summary>
    public Dictionary<string, WindowCapture> Captures { get; } = [];

    /// <summary>The color a window is drawn in when it has no entry in <see cref="Captures"/>.</summary>
    public Dictionary<string, (byte R, byte G, byte B)> WindowColor { get; } = [];

    /// <summary>Child window processes a window reports (another application's embedded window, for the refusal).</summary>
    public Dictionary<string, int[]> ChildProcesses { get; } = [];

    /// <summary>Runs right after a window is captured (a window that moves, or a field that gets text, meanwhile).</summary>
    public Action<FakeNode>? AfterCapture { get; set; }

    /// <summary>Windows Windows scales for their display (DPI virtualization).</summary>
    public HashSet<string> DpiScaled { get; } = [];

    /// <summary>GetWindowRect: the window's bounds as they are now.</summary>
    public PixelRect? GetWindowRect(IUiNode window) => ((FakeNode)window).Bounds;

    /// <summary>Controls with their own native window: GetWindowRect of it (absent: no native window).</summary>
    public Dictionary<string, PixelRect> NativeRects { get; } = [];
    public PixelRect? GetNativeRect(IUiNode element) => NativeRects.TryGetValue(element.Id, out var r) ? r : null;

    /// <summary>Runs before each window is captured (a slow app: advance a fake clock).</summary>
    public Action? BeforeCapture { get; set; }

    /// <summary>How many window captures were made.</summary>
    public int CaptureCount { get; private set; }

    public WindowCapture? CaptureWindow(IUiNode window)
    {
        CaptureCount++;
        BeforeCapture?.Invoke();
        var c = CaptureNow((FakeNode)window);
        AfterCapture?.Invoke((FakeNode)window);
        return c;
    }

    private WindowCapture? CaptureNow(FakeNode n)
    {
        if (Captures.TryGetValue(n.Id, out var c)) return c;
        if (n.Bounds is not { IsEmpty: false } b) return null;
        var (r, g, bl) = WindowColor.TryGetValue(n.Id, out var col) ? col : ((byte)200, (byte)200, (byte)200);
        var px = new byte[b.Width * b.Height * 4];
        for (var i = 0; i < px.Length; i += 4)
        {
            px[i] = bl;
            px[i + 1] = g;
            px[i + 2] = r;
            px[i + 3] = 255;
        }
        return new WindowCapture(b, px, ChildProcesses.TryGetValue(n.Id, out var pids) ? pids : [], DpiScaled.Contains(n.Id));
    }

    /// <summary>The clipboard's Unicode text (null: no text on it). Setting it alone changes neither the owner nor the
    /// sequence number; <see cref="Copy"/> does what an application's copy does.</summary>
    public string? ClipboardText { get; set; }

    /// <summary>The process of the clipboard's owner window (null: no window owns it).</summary>
    public int? ClipboardOwnerPid { get; set; }

    /// <summary>GetClipboardSequenceNumber: every <see cref="Copy"/> adds one.</summary>
    public uint ClipboardSequence { get; set; } = 7;

    /// <summary>How many times the clipboard was opened (including opens that found it busy).</summary>
    public int ClipboardReads { get; private set; }

    /// <summary>How many times text was copied out of the open clipboard (after the check let it through).</summary>
    public int ClipboardTextReads { get; private set; }

    /// <summary>The next this many reads find the clipboard held by another application.</summary>
    public int ClipboardBusy { get; set; }

    /// <summary>An application's copy: new text, its owner window's process, and a new sequence number.</summary>
    public void Copy(string? text, int? ownerPid)
    {
        ClipboardText = text;
        ClipboardOwnerPid = ownerPid;
        ClipboardSequence++;
    }

    public uint GetClipboardSequenceNumber() => ClipboardSequence;

    /// <summary>How many times the clipboard was emptied.</summary>
    public int ClipboardClears { get; private set; }

    /// <summary>The next this many clears find the clipboard held by another application (ClearClipboard answers false).</summary>
    public int ClipboardClearBusy { get; set; }

    /// <summary>As EmptyClipboard opened with no owner window: no text, no owner, a new sequence number.</summary>
    public bool ClearClipboard()
    {
        if (ClipboardClearBusy > 0)
        {
            ClipboardClearBusy--;
            return false;
        }
        ClipboardClears++;
        ClipboardText = null;
        ClipboardOwnerPid = null;
        ClipboardSequence++;
        return true;
    }

    /// <summary>When set, reads go through <see cref="ClipboardCall"/>, as the Windows driver's do, and each waits for
    /// this event inside it before it opens the clipboard (an owner that does not hand over its text).</summary>
    public ManualResetEventSlim? ClipboardHang { get; set; }

    /// <summary>The one-at-a-time, time-limited call the Windows driver reads the clipboard through (a short limit here).</summary>
    public TimedCall ClipboardCall { get; } = TimedCall.Clipboard(TimeSpan.FromMilliseconds(300));

    public string? ReadClipboardText(int maxChars, Action<ClipboardState> check)
    {
        if (ClipboardHang is not { } hang) return ReadClipboardNow(maxChars, check);
        return ClipboardCall.Run(() =>
        {
            hang.Wait();
            return ReadClipboardNow(maxChars, check);
        });
    }

    private string? ReadClipboardNow(int maxChars, Action<ClipboardState> check)
    {
        ClipboardReads++;
        if (ClipboardBusy > 0)
        {
            ClipboardBusy--;
            throw new RetryableActionException("another application holds the clipboard");
        }
        check(new ClipboardState(ClipboardOwnerPid, ClipboardSequence));
        ClipboardTextReads++;
        // As the Windows driver: at most maxChars + 1 characters, so the caller can tell the text is longer.
        return ClipboardText is null || ClipboardText.Length <= maxChars ? ClipboardText : ClipboardText[..(maxChars + 1)];
    }

    /// <summary>The grids elements open as (by element id); an element without one holds no rows.</summary>
    public Dictionary<string, FakeGrid> Grids { get; } = [];

    public IUiGrid? OpenGrid(IUiNode element) => Grids.TryGetValue(element.Id, out var g) ? g : null;
}

/// <summary>
/// A grid that virtualizes its rows as WPF's DataGrid does: it holds only <see cref="View"/> rows from <see cref="Top"/>
/// in its tree, and one scroll moves <see cref="Step"/> rows (fewer than the view: pages overlap). Without
/// <see cref="Scrolls"/> it holds every row and does not scroll (a Win32 list view, a WinForms DataGridView).
/// </summary>
public sealed class FakeGrid : IUiGrid
{
    private int? _saved;

    public FakeGrid(int rows, int columns = 3, string prefix = "")
    {
        Headers = Enumerable.Range(0, columns).Select(c => $"Column {c}").ToList();
        for (var r = 0; r < rows; r++) Rows.Add(Enumerable.Range(0, columns).Select(c => $"{prefix}r{r}c{c}").ToArray());
    }

    public List<string[]> Rows { get; } = [];
    public IReadOnlyList<string> Headers { get; set; }
    /// <summary>The header elements (none by default: a grid whose headers are text only).</summary>
    public IReadOnlyList<IUiNode?> HeaderElements { get; set; } = [];
    /// <summary>The element of a cell, by row and column (the others have none): a password field, a credential-like id.</summary>
    public Dictionary<(int Row, int Column), FakeNode> CellNodes { get; } = [];
    /// <summary>Whether it states its row count (UI Automation's Grid.RowCount); <see cref="StatedCount"/> overrides it.</summary>
    public bool StatesCount { get; set; } = true;
    public int? StatedCount { get; set; }
    public int? RowCount => StatedCount ?? (StatesCount ? Rows.Count : null);
    public bool Scrolls { get; set; } = true;
    public int View { get; set; } = 13;
    public int Step { get; set; } = 11;
    public int Top { get; set; }
    /// <summary>Rows carry no index (no GridItem on their cells).</summary>
    public bool Unnumbered { get; set; }
    /// <summary>Runs after every scroll down (the app changes its rows meanwhile).</summary>
    public Action<FakeGrid>? OnScroll { get; set; }
    /// <summary>How many times it scrolled down.</summary>
    public int ScrolledDown { get; private set; }
    public int Restores { get; private set; }
    /// <summary>How many times its rows were read (<see cref="RowsInView"/>).</summary>
    public int RowReads { get; private set; }
    /// <summary>Each row's element, by row (<see cref="AttachTo"/>); a row without one has none. Those out of view are
    /// offscreen.</summary>
    public Dictionary<int, FakeNode> RowNodes { get; } = [];
    /// <summary>Whether <see cref="BringIntoView"/> works (UI Automation's ScrollItem); without it the reader scrolls
    /// from the top.</summary>
    public bool ScrollsItems { get; set; } = true;
    public int BroughtIntoView { get; private set; }

    /// <summary>
    /// Gives every row an element (a DataItem) and every cell without one an element (a Custom named by its text), all
    /// below <paramref name="grid"/>, as a grid's tree holds them: row targets act on them.
    /// </summary>
    public FakeGrid AttachTo(FakeNode grid)
    {
        for (var r = 0; r < Rows.Count; r++)
        {
            var row = new FakeNode("DataItem", $"Item {r}");
            grid.Add(row);
            RowNodes[r] = row;
            for (var c = 0; c < Rows[r].Length; c++)
            {
                if (!CellNodes.TryGetValue((r, c), out var cell)) CellNodes[(r, c)] = cell = new FakeNode("Custom", Rows[r][c]);
                row.Add(cell);
            }
        }
        RowsInView();
        RowReads = 0;
        return this;
    }

    public IReadOnlyList<GridRow> RowsInView()
    {
        RowReads++;
        var first = Scrolls ? Top : 0;
        var count = Scrolls ? Math.Min(View, Math.Max(0, Rows.Count - first)) : Rows.Count;
        foreach (var (r, node) in RowNodes) node.IsOffscreen = r < first || r >= first + count;
        return Enumerable.Range(first, count).Select(i => new GridRow(Unnumbered ? null : i, Rows[i], RowNodes.GetValueOrDefault(i),
            Enumerable.Range(0, Rows[i].Length).Select(c => CellNodes.TryGetValue((i, c), out var n) ? (IUiNode?)n : null).ToList())).ToList();
    }

    public GridRow? BringIntoView(GridRow row)
    {
        if (!ScrollsItems || row.Index is not int i || i >= Rows.Count) return null;
        BroughtIntoView++;
        if (Scrolls && (i < Top || i >= Top + View)) Top = Math.Max(0, Math.Min(i, Rows.Count - View));
        return RowsInView().FirstOrDefault(r => r.Index == i);
    }

    public void ScrollToTop()
    {
        if (!Scrolls) return;
        _saved ??= Top;
        Top = 0;
    }

    public bool ScrollDown()
    {
        if (!Scrolls || Top + View >= Rows.Count) return false;
        _saved ??= Top;
        Top = Math.Min(Top + Step, Rows.Count - View);
        ScrolledDown++;
        OnScroll?.Invoke(this);
        return true;
    }

    public void Restore()
    {
        if (_saved is int s) Top = s;
        _saved = null;
        Restores++;
    }
}

/// <summary>Processes by id with fixed names; Start hands out new ids.</summary>
public sealed class FakeProcessHost : IProcessHost
{
    private int _nextPid = 1000;
    public Dictionary<int, string> Names { get; } = [];
    public Dictionary<int, string> Paths { get; } = [];
    public Dictionary<int, int> Parents { get; } = [];
    public List<int> Killed { get; } = [];
    public List<(string Path, IReadOnlyList<string> Args)> Started { get; } = [];

    /// <summary>The exe name the next Start reports for its process.</summary>
    public string NextName { get; set; } = "ErpDemo.exe";

    public int Start(string exePath, IReadOnlyList<string> args)
    {
        var pid = _nextPid++;
        Names[pid] = NextName;
        Paths[pid] = exePath;
        Started.Add((exePath, args));
        OnStart?.Invoke(pid);
        return pid;
    }

    /// <summary>Runs inside Start (for example to end the run while the app is starting).</summary>
    public Action<int>? OnStart { get; set; }

    public string? GetExeName(int pid) => Names.TryGetValue(pid, out var n) ? n : null;
    public string? GetExePath(int pid) => Paths.TryGetValue(pid, out var p) ? p : null;
    public int? GetParentPid(int pid) => Parents.TryGetValue(pid, out var p) ? p : null;

    /// <summary>Ids that now belong to another process: the process the run launched with that id ended and the id was
    /// given out again (the real host tells them apart by start time).</summary>
    public HashSet<int> Reused { get; } = [];

    public bool IsLaunched(int pid) => !Reused.Contains(pid);

    public bool IsDescendantOf(int pid, IReadOnlyCollection<int> roots)
    {
        int? cur = pid;
        for (var i = 0; i < 16 && cur is int c; i++)
        {
            cur = GetParentPid(c);
            if (cur is int p && roots.Contains(p) && !Reused.Contains(p)) return true;
        }
        return false;
    }

    /// <summary>Everything done to processes, in order: "close:pid", "kill:pid" (only for a process still running).</summary>
    public List<string> Events { get; } = [];
    public List<int> CloseRequested { get; } = [];
    /// <summary>Processes that have ended (an app that closed, or ended before the run did).</summary>
    public HashSet<int> Exited { get; } = [];
    /// <summary>Processes that end when asked to close; any other ignores the request (as at "Save changes?").</summary>
    public HashSet<int> ClosesOnRequest { get; } = [];
    /// <summary>Runs when a process is stopped by force or released (for example to look at the export folder).</summary>
    public Action<int>? OnKill { get; set; }

    public bool HasExited(int pid) => Exited.Contains(pid);

    public void RequestClose(int pid)
    {
        Events.Add($"close:{pid}");
        CloseRequested.Add(pid);
        if (ClosesOnRequest.Contains(pid)) Exited.Add(pid);
    }

    /// <summary>Like the real host: only a process still running counts as stopped by force.</summary>
    public void KillTree(int pid)
    {
        OnKill?.Invoke(pid);
        if (Exited.Add(pid))
        {
            Killed.Add(pid);
            Events.Add($"kill:{pid}");
        }
    }
}

/// <summary>Records private directories; the writable answer is set by the test.</summary>
public sealed class FakePathSecurity : IPathSecurity
{
    public List<string> Private { get; } = [];
    public bool Writable { get; set; }

    public void CreatePrivateDirectory(string path)
    {
        Directory.CreateDirectory(path);
        Private.Add(Path.GetFullPath(path));
    }

    public bool IsWritableByRunnerUser(string file) => Writable;

    /// <summary>What <see cref="NonAdminWriteAccess"/> answers for a path (none: only administrators can change it).</summary>
    public Dictionary<string, string> NonAdmin { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Every path <see cref="NonAdminWriteAccess"/> was asked about, in order.</summary>
    public List<string> AskedNonAdmin { get; } = [];

    public string? NonAdminWriteAccess(string path)
    {
        AskedNonAdmin.Add(path);
        return NonAdmin.TryGetValue(path, out var why) ? why : null;
    }

    public void WritePrivateFile(string path, string text) => new DefaultPathSecurity().WritePrivateFile(path, text);
}
