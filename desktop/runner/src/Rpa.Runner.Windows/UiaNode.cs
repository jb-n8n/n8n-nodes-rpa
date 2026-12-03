using System.Runtime.InteropServices;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Conditions;
using FlaUI.Core.Definitions;
using FlaUI.Core.Exceptions;
using FlaUI.UIA3;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Windows;

/// <summary>An <see cref="IUiNode"/> over a FlaUI element. Every UI Automation failure that means "the element is gone"
/// becomes <see cref="ElementGoneException"/>, which the core retries.</summary>
internal sealed class UiaNode : IUiNode
{
    private readonly UIA3Automation _automation;
    private string? _id;

    public UiaNode(UIA3Automation automation, AutomationElement element)
    {
        _automation = automation;
        Element = element;
    }

    public AutomationElement Element { get; }

    public string Id => _id ??= Guard(() =>
    {
        var rid = Element.Properties.RuntimeId.ValueOrDefault;
        return rid is { Length: > 0 } ? string.Join('.', rid) : "h" + Element.Properties.NativeWindowHandle.ValueOrDefault;
    });

    public string ControlType => Guard(() => Element.Properties.ControlType.ValueOrDefault.ToString());
    public string Name => Guard(() => Element.Properties.Name.ValueOrDefault ?? "");
    public string AutomationId => Guard(() => Element.Properties.AutomationId.ValueOrDefault ?? "");
    public string ClassName => Guard(() => Element.Properties.ClassName.ValueOrDefault ?? "");
    public bool IsEnabled => Guard(() => Element.Properties.IsEnabled.ValueOrDefault);
    public bool IsOffscreen => Guard(() => Element.Properties.IsOffscreen.ValueOrDefault);
    public bool IsPassword => Guard(() => Element.Properties.IsPassword.ValueOrDefault);

    // Fails closed: a pattern that cannot be read counts as not expandable (probe mode then treats it as a command).
    public bool Expandable => Guard(() =>
    {
        if (!Element.Patterns.ExpandCollapse.IsSupported) return false;
        try { return Element.Patterns.ExpandCollapse.Pattern.ExpandCollapseState.Value != ExpandCollapseState.LeafNode; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or UnauthorizedAccessException or InvalidOperationException) { return false; }
    });

    public int ProcessId => Guard(() => Element.Properties.ProcessId.ValueOrDefault);
    public IntPtr Handle => Guard(() => Element.Properties.NativeWindowHandle.ValueOrDefault);

    /// <summary>The rectangle of the element's own native window (GetWindowRect), or null when it has none.</summary>
    public PixelRect? NativeRect => Guard(() =>
    {
        var h = Element.Properties.NativeWindowHandle.ValueOrDefault;
        if (h == IntPtr.Zero || !Native.GetWindowRect(h, out var r)) return (PixelRect?)null;
        return new PixelRect(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
    });

    public PixelRect? Bounds => Guard(() =>
    {
        if (!Element.Properties.BoundingRectangle.TryGetValue(out var r)) return (PixelRect?)null;
        return new PixelRect(r.X, r.Y, r.Width, r.Height);
    });

    /// <summary>The value; for a field made of parts (a web page's date input) only where its parts agree with it
    /// (<see cref="FieldParts"/>), else null: the value cannot be read, so a snapshot leaves it out and a fill's
    /// read-back does not take it.</summary>
    public string? Value => Guard(() =>
    {
        if (!Element.Patterns.Value.IsSupported) return null;
        string? value;
        try { value = Element.Patterns.Value.Pattern.Value.ValueOrDefault; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or UnauthorizedAccessException) { return null; }
        var agreement = FieldParts.Compare(value, Parts);
        if (agreement == PartsAgreement.NoParts) return value;
        return FieldParts.MayReturn(agreement, PartsTyped.Contains(Id)) ? value : null;
    });

    /// <summary>The parts of a field made of parts (the Spinner children of an Edit, as in a web page's date input), as
    /// their range values show them; empty for any other element.</summary>
    public IReadOnlyList<FieldPart> Parts => Guard<IReadOnlyList<FieldPart>>(() =>
    {
        if (Element.Properties.ControlType.ValueOrDefault != FlaUI.Core.Definitions.ControlType.Edit) return [];
        var parts = new List<FieldPart>();
        foreach (var spinner in Element.FindAllChildren(_automation.ConditionFactory.ByControlType(FlaUI.Core.Definitions.ControlType.Spinner)))
        {
            if (!spinner.Patterns.RangeValue.IsSupported)
            {
                parts.Add(new FieldPart(null, null, null));
                continue;
            }
            var r = spinner.Patterns.RangeValue.Pattern;
            parts.Add(new FieldPart(Number(() => r.Value.Value), Number(() => r.Minimum.Value), Number(() => r.Maximum.Value)));
        }
        return parts;
    });

    private static double? Number(Func<double> read)
    {
        try { return read(); }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or InvalidOperationException) { return null; }
    }

    /// <summary>The longest document text read whole; longer counts as unreadable (the element is covered whole).</summary>
    private const int MaxDocumentText = 200_000;

    public IReadOnlyList<string>? OtherTexts => Guard(() =>
    {
        var list = new List<string>();
        try
        {
            // A value the element has but that cannot be read (Value answers null then) counts as unreadable content.
            if (Element.Patterns.Value.IsSupported) _ = Element.Patterns.Value.Pattern.Value.Value;
            if (Element.Patterns.LegacyIAccessible.IsSupported)
            {
                var l = Element.Patterns.LegacyIAccessible.Pattern;
                list.Add(l.Name.ValueOrDefault ?? "");
                list.Add(l.Value.ValueOrDefault ?? "");
            }
            if (Element.Patterns.Text.IsSupported)
            {
                var text = Element.Patterns.Text.Pattern.DocumentRange.GetText(MaxDocumentText + 1) ?? "";
                if (text.Length > MaxDocumentText) return (IReadOnlyList<string>?)null;
                list.Add(text);
            }
        }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or UnauthorizedAccessException or InvalidOperationException)
        {
            return null;
        }
        return list;
    });

    public IReadOnlyList<IUiNode> RawDescendants() => Guard(() =>
        (IReadOnlyList<IUiNode>)Element.FindAll(TreeScope.Descendants, TrueCondition.Default).Select(e => (IUiNode)new UiaNode(_automation, e)).ToList());

    public IReadOnlyList<IUiNode> GetChildren() => Guard(() =>
    {
        var walker = _automation.TreeWalkerFactory.GetControlViewWalker();
        var list = new List<IUiNode>();
        var child = walker.GetFirstChild(Element);
        while (child is not null && list.Count < 5000)
        {
            list.Add(new UiaNode(_automation, child));
            child = walker.GetNextSibling(child);
        }
        return (IReadOnlyList<IUiNode>)list;
    });

    public IUiNode? GetParent() => Guard(() =>
    {
        var p = _automation.TreeWalkerFactory.GetControlViewWalker().GetParent(Element);
        return p is null ? null : (IUiNode)new UiaNode(_automation, p);
    });

    public IReadOnlyList<IUiNode> FindDescendants(Cond cond) => Guard(() =>
    {
        var cf = _automation.ConditionFactory;
        var parts = new List<ConditionBase>();
        if (cond.ControlType is not null)
        {
            if (!Enum.TryParse<ControlType>(cond.ControlType, ignoreCase: true, out var ct) || !Enum.IsDefined(ct))
                return (IReadOnlyList<IUiNode>)[];
            parts.Add(cf.ByControlType(ct));
        }
        if (cond.AutomationId is not null) parts.Add(cf.ByAutomationId(cond.AutomationId));
        if (cond.Name is not null) parts.Add(cf.ByName(cond.Name));
        if (cond.ClassName is not null) parts.Add(cf.ByClassName(cond.ClassName));
        // The control view, like the tree walker GetChildren and GetParent use.
        parts.Add(new PropertyCondition(_automation.PropertyLibrary.Element.IsControlElement, true));
        ConditionBase condition = parts.Count == 1 ? parts[0] : new AndCondition(parts.ToArray());
        return Element.FindAll(TreeScope.Descendants, condition).Select(e => (IUiNode)new UiaNode(_automation, e)).ToList();
    });

    public override string ToString() => $"{ControlType} \"{AutomationId}\"";

    internal static T Guard<T>(Func<T> read)
    {
        try { return read(); }
        catch (ElementNotAvailableException e) { throw new ElementGoneException("element not available", e); }
        catch (TimeoutException e) { throw new ElementGoneException("the app did not answer in time", e); }
        // FlaUI turns some failed UI Automation calls into a Win32Exception (an app that does not answer yet, such as a
        // WebView2 page building its accessibility tree): the core waits and looks again, as for a timeout.
        catch (System.ComponentModel.Win32Exception e) { throw new ElementGoneException("the app did not answer", e); }
        catch (COMException e) when (IsGone(e)) { throw new ElementGoneException("element not available", e); }
    }

    internal static void Guard(Action act) => Guard(() =>
    {
        act();
        return 0;
    });

    // UIA_E_ELEMENTNOTAVAILABLE, UIA_E_NOTSUPPORTED on a dead element, RPC failures when the app exited.
    private static bool IsGone(COMException e) =>
        e.HResult is unchecked((int)0x80040201) or unchecked((int)0x800706BA) or unchecked((int)0x800706BE) or unchecked((int)0x80010108);
}

/// <summary>
/// The fields made of parts the runner typed into (one of their parts, or the whole from its first part), by runtime
/// id, the latest few hundred: a field whose parts' mapping is unknown is not read after that (FieldParts.MayReturn).
/// </summary>
internal static class PartsTyped
{
    private const int Most = 256;
    private static readonly Queue<string> Order = new();
    private static readonly HashSet<string> Ids = new(StringComparer.Ordinal);

    public static void Add(string id)
    {
        lock (Ids)
        {
            if (!Ids.Add(id)) return;
            Order.Enqueue(id);
            if (Order.Count > Most) Ids.Remove(Order.Dequeue());
        }
    }

    public static bool Contains(string id)
    {
        lock (Ids) return Ids.Contains(id);
    }
}

/// <summary>A window known only by its handle (UI Automation could not wrap it): enough for the foreground policy.</summary>
internal sealed class HwndNode(IntPtr hwnd) : IUiNode
{
    public string Id => "h" + hwnd;
    public string ControlType => "Window";
    public string Name => Native.TitleOf(hwnd);
    public string AutomationId => "";
    public string ClassName => Native.ClassOf(hwnd);
    public bool IsEnabled => true;
    public bool IsOffscreen => false;
    public bool IsPassword => false;
    public bool Expandable => false;
    public int ProcessId => Native.PidOf(hwnd);
    public string? Value => null;
    public IntPtr Handle => hwnd;
    public PixelRect? Bounds => Native.GetWindowRect(hwnd, out var r) ? new PixelRect(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top) : null;
    public IReadOnlyList<IUiNode> GetChildren() => [];
    public IUiNode? GetParent() => null;
    public IReadOnlyList<string>? OtherTexts => null;
    public IReadOnlyList<IUiNode> RawDescendants() => throw new ElementGoneException("the window cannot be read through UI Automation");
    // Its contents cannot be read, so it cannot answer "holds no write control": callers that fail closed on a gone
    // element (WindowHasWriteControl) treat it as holding one.
    public IReadOnlyList<IUiNode> FindDescendants(Cond cond) => throw new ElementGoneException("the window cannot be read through UI Automation");
}
