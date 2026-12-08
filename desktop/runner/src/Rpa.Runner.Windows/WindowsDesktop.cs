using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.Core.Exceptions;
using FlaUI.Core.Input;
using FlaUI.Core.WindowsAPI;
using FlaUI.UIA3;
using Rpa.Runner.Core;
using Rpa.Runner.Core.Policy;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Windows;

/// <summary>
/// The desktop over FlaUI (UI Automation 3). Actions prefer UI Automation patterns (Invoke, Value, Toggle,
/// SelectionItem, ExpandCollapse), which reach the element without moving the mouse or depending on focus; mouse and
/// keyboard input are the fallback, and before any real input the element that would receive it is passed to the
/// core's guard.
/// </summary>
public sealed class WindowsDesktop : IDesktop, IDisposable
{
    /// <summary>How long a pattern call may block before the runner assumes it opened a modal dialog and moves on.</summary>
    private static readonly TimeSpan ModalDetach = TimeSpan.FromMilliseconds(1500);

    private readonly UIA3Automation _automation = new();

    public WindowsDesktop()
    {
        // Physical pixels everywhere, so UI Automation's coordinates match the mouse's (PER_MONITOR_AWARE_V2 = -4).
        Native.SetProcessDpiAwarenessContext(new IntPtr(-4));
    }

    public void Dispose() => _automation.Dispose();

    public SessionState GetSessionState()
    {
        var interactive = Environment.UserInteractive &&
                          Native.ProcessIdToSessionId(Native.GetCurrentProcessId(), out var session) && session != 0;
        var desk = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS);
        if (desk == IntPtr.Zero) return new SessionState(interactive, Locked: true, InputDesktopReachable: false);
        try
        {
            var sb = new StringBuilder(256);
            var name = Native.GetUserObjectInformation(desk, Native.UOI_NAME, sb, sb.Capacity * 2, out _) ? sb.ToString() : "";
            // "Default" is the user's desktop; "Winlogon" (lock screen) or the secure desktop means locked.
            return new SessionState(interactive, Locked: !string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase), InputDesktopReachable: true);
        }
        finally
        {
            Native.CloseDesktop(desk);
        }
    }

    public IReadOnlyList<IUiNode> GetTopLevelWindows()
    {
        var list = new List<IUiNode>();
        foreach (var h in Native.VisibleTopLevelWindows())
        {
            var n = Wrap(h);
            if (n is not null) list.Add(n);
        }
        return list;
    }

    public IUiNode? GetForegroundWindow()
    {
        var h = Native.GetForegroundWindow();
        return h == IntPtr.Zero ? null : (IUiNode?)Wrap(h) ?? new HwndNode(h);
    }

    public IUiNode? GetFocusedElement()
    {
        try { return new UiaNode(_automation, _automation.FocusedElement()); }
        catch (Exception e) when (e is COMException or ElementNotAvailableException or TimeoutException or System.ComponentModel.Win32Exception) { return null; }
    }

    public IUiNode? GetTopLevelWindowOf(IUiNode element)
    {
        var root = _automation.GetDesktop();
        var walker = _automation.TreeWalkerFactory.GetControlViewWalker();
        var cur = ((UiaNode)element).Element;
        return UiaNode.Guard(() =>
        {
            for (var i = 0; i < 200; i++)
            {
                var parent = walker.GetParent(cur);
                if (parent is null || parent.Equals(root)) return new UiaNode(_automation, cur);
                cur = parent;
            }
            return (IUiNode?)null;
        });
    }

    public IUiNode? GetOwnerWindow(IUiNode window)
    {
        var h = window is UiaNode u ? u.Handle : window is HwndNode hn ? hn.Handle : IntPtr.Zero;
        if (h == IntPtr.Zero) return null;
        var owner = Native.GetWindow(h, Native.GW_OWNER);
        return owner == IntPtr.Zero ? null : (IUiNode?)Wrap(owner) ?? new HwndNode(owner);
    }

    public bool BringToForeground(IUiNode window)
    {
        var h = window is UiaNode u ? u.Handle : window is HwndNode hn ? hn.Handle : IntPtr.Zero;
        if (h == IntPtr.Zero) return false;
        if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
        if (Native.SetForegroundWindow(h) && Native.GetForegroundWindow() == h) return true;
        // The usual workaround for the foreground lock: share input state with the current foreground thread.
        var fg = Native.GetForegroundWindow();
        var fgThread = fg == IntPtr.Zero ? 0 : Native.GetWindowThreadProcessId(fg, out _);
        var me = Native.GetCurrentThreadId();
        var attached = fgThread != 0 && fgThread != me && Native.AttachThreadInput(me, fgThread, true);
        try
        {
            Native.BringWindowToTop(h);
            Native.SetForegroundWindow(h);
        }
        finally
        {
            if (attached) Native.AttachThreadInput(me, fgThread, false);
        }
        if (Native.GetForegroundWindow() != h)
        {
            try { ((UiaNode)window).Element.Focus(); }
            catch (Exception e) when (e is COMException or ElementNotAvailableException or InvalidCastException) { }
        }
        return Native.GetForegroundWindow() == h;
    }

    public string? Perform(UiOperation op)
    {
        var node = (UiaNode)op.Element;
        var el = node.Element;
        if (op.Action is not (ActionKind.Read or ActionKind.Focus) && !node.IsEnabled)
            throw RetryableActionException.Disabled();
        switch (op.Action)
        {
            case ActionKind.Click:
                Click(el, op);
                return null;
            case ActionKind.DoubleClick:
                MouseAt(el, op, Mouse.DoubleClick);
                return null;
            case ActionKind.Type:
                Type(node, op);
                return null;
            case ActionKind.Select:
                Choices.Choose(new UiaChoice(_automation, el), op.Text!, new PollingWait(op.Timeout));
                return null;
            case ActionKind.Check:
            case ActionKind.Uncheck:
                SetChecked(el, op.Action == ActionKind.Check, op);
                return null;
            case ActionKind.Key:
                SendKey(el, op);
                return null;
            case ActionKind.Read:
                return Read(node, op);
            case ActionKind.Expand:
                Expand(el, op);
                return null;
            case ActionKind.Focus:
                UiaNode.Guard(() => el.Focus());
                return null;
            default:
                throw RpcErrors.InvalidParamsError("unknown action");
        }
    }

    private void Click(AutomationElement el, UiOperation op)
    {
        var ct = UiaNode.Guard(() => el.Properties.ControlType.ValueOrDefault);
        var p = el.Patterns;
        // A menu item with a submenu opens it, and the step succeeds once it shows open; one already open stays open (a
        // mouse click would close it). A leaf runs its command.
        if (ct is ControlType.MenuItem or ControlType.SplitButton && p.ExpandCollapse.IsSupported &&
            Opening.Open(new UiaOpen(el), new PollingWait(op.Timeout), Opening.MenuDidNotOpen))
            return;
        if (ct is ControlType.ListItem or ControlType.TabItem or ControlType.TreeItem or ControlType.DataItem && p.SelectionItem.IsSupported)
        {
            Detached(() => p.SelectionItem.Pattern.Select());
            return;
        }
        if (ct is ControlType.CheckBox or ControlType.RadioButton && p.Toggle.IsSupported)
        {
            Detached(() => p.Toggle.Pattern.Toggle());
            return;
        }
        // Buttons and leaf menu items get a real click: a UI Automation Invoke that opens a modal dialog keeps the app's
        // provider busy until the dialog closes, and every later UI Automation call into the app times out meanwhile.
        if (UiaNode.Guard(() => !el.Properties.IsOffscreen.ValueOrDefault && el.TryGetClickablePoint(out _)) || !p.Invoke.IsSupported)
        {
            MouseAt(el, op, Mouse.Click);
            return;
        }
        Detached(() => p.Invoke.Pattern.Invoke());
    }

    private void MouseAt(AutomationElement el, UiOperation op, Action<Point, MouseButton> click)
    {
        var point = UiaNode.Guard(() => el.TryGetClickablePoint(out var pt) ? pt : Center(el.BoundingRectangle));
        AutomationElement receiver;
        try { receiver = _automation.FromPoint(point); }
        catch (Exception e) when (e is COMException or ElementNotAvailableException or TimeoutException)
        {
            throw new RetryableActionException("nothing to click at the element's position");
        }
        op.Guard(new UiaNode(_automation, receiver));
        Mouse.Position = point; // no animated move
        click(point, MouseButton.Left);
        Wait.UntilInputIsProcessed();
    }

    /// <summary>
    /// Types like a person into an editable text field (Edit, Document, editable ComboBox): the field is cleared through
    /// its value pattern, then each character goes in as a Unicode keystroke (no virtual keys, so no modifiers, mnemonics
    /// or shortcuts), so the app sees real typing (a Save dialog ignores a file name set behind its back). Before every
    /// character the window manager must still report the same foreground and focus window, and every 16 characters
    /// the full receiver check runs again. Elements that are not editable text take the value directly or refuse; the
    /// runner never sends editing keys (Ctrl+A, Delete) of its own.
    /// Then the field is read back (reading is not input), and the step succeeds only when it shows what was typed,
    /// allowing for the control's own formatting (FillCheck.Shows).
    /// A password field is never read as text: its count (PasswordLength, PasswordCount) must show as many characters
    /// as were typed, with the same direct set and second check as any field when it does not.
    /// </summary>
    private void Type(UiaNode node, UiOperation op)
    {
        var el = node.Element;
        var text = op.Text ?? "";
        var value = el.Patterns.Value;
        var settable = value.IsSupported && !UiaNode.Guard(() => value.Pattern.IsReadOnly.ValueOrDefault);
        if (!settable) throw RpcErrors.InvalidParamsError("the element does not take typed text");
        var ct = UiaNode.Guard(() => el.Properties.ControlType.ValueOrDefault);
        var wait = new PollingWait(op.Timeout);
        var password = node.IsPassword;
        var count = password ? new PasswordCount(text) : null;
        var editable = ct is ControlType.Edit or ControlType.Document or ControlType.ComboBox;
        // A part of a field made of parts: the field's value does not follow it (FieldParts), noted for its reads.
        if (ct == ControlType.Spinner && node.GetParent() is UiaNode field) PartsTyped.Add(field.Id);
        if (!editable || text.Any(char.IsControl))
        {
            if (!TrySetValue(el, text)) throw new RetryableActionException("the field did not take the text");
            if (Holds(node, op, text, count, wait, last: true)) return;
            // A part of a date or time field (a spinner of a web page's date input) can ignore a value set behind its
            // back and take the same digits typed into it, as a person types them.
            if (ct == ControlType.Spinner && !password && !text.Any(char.IsControl))
            {
                TypeKeys(node, node, op, text, clear: false, null);
                if (Shows(node, text, wait)) return;
            }
            throw NotTaken(node, text, password);
        }
        // A field made of parts (a web page's date input: month, day, year) sends digits to whichever part has the focus,
        // so the typing starts in its first part, where a person clicks.
        // Such a field is not cleared: a web page ignores an empty value set on it, and each part's digits replace it.
        var firstPart = ct == ControlType.Edit ? FirstPart(el) : null;
        // The value of a field made of parts does not follow digits typed into them (FieldParts): noted for its reads.
        if (firstPart is not null) PartsTyped.Add(node.Id);
        TypeKeys(node, firstPart ?? node, op, text, clear: firstPart is null, count);
        if (Holds(node, op, text, count, wait, last: false)) return;
        // The app changed what was typed (an autocompletion, or a field that formats as it is typed), or the keys did
        // not all land: the text is set directly, then checked again.
        if (!TrySetValue(el, text)) throw new RetryableActionException("the field did not take the typed text");
        if (Holds(node, op, text, count, wait, last: true)) return;
        throw NotTaken(node, text, password);
    }

    private static bool Shows(UiaNode node, string text, IUiWait wait) =>
        FillCheck.WaitShows(() => node.Value, text, wait, System.Globalization.CultureInfo.CurrentCulture);

    /// <summary>Whether the field holds the fill (<paramref name="count"/>: a password field's). A password field that
    /// shows no count of its characters (no mask, no window text length), or whose count cannot be trusted, cannot be
    /// confirmed: its fill succeeds once every character went to it, as it always did, and the log line says so.</summary>
    private static bool Holds(UiaNode node, UiOperation op, string text, PasswordCount? count, IUiWait wait, bool last)
    {
        if (count is null) return Shows(node, text, wait);
        switch (count.Wait(() => PasswordLength(node, text.Length), wait, last))
        {
            case PasswordFill.Confirmed:
                op.Note?.Invoke(FillCheck.PasswordConfirmedNote);
                return true;
            case PasswordFill.NotConfirmable:
                op.Note?.Invoke(FillCheck.PasswordNotConfirmableNote);
                return true;
            case PasswordFill.Untrusted:
                op.Note?.Invoke(FillCheck.PasswordUntrustedNote);
                return true;
            default:
                return false;
        }
    }

    /// <summary>The step's failure: what the field shows instead, and for a password field only that it did not take
    /// the text (never the password, its length or what the field holds).</summary>
    private static RetryableActionException NotTaken(UiaNode node, string text, bool password) =>
        new(password ? FillCheck.PasswordNotTaken : FillCheck.Mismatch(text, node.Value));

    /// <summary>
    /// How many characters a password field holds, without its text. A field with its own window (Win32, WinForms) never
    /// has its text pattern read: WinForms' gives the password itself. A Win32 edit answers WM_GETTEXTLENGTH with the
    /// length only (its value is a fixed text); another windowed field has no count. Fields without a window show masks:
    /// a web page's value and document text are a bullet per character, a WPF PasswordBox's document text is (its value
    /// is always empty). Null when the field shows no count.
    /// </summary>
    private static int? PasswordLength(UiaNode node, int typedLength)
    {
        var h = node.Handle;
        if (h != IntPtr.Zero) return FillCheck.IsWin32Edit(node.ClassName) ? Native.TextLength(h) : null;
        return FillCheck.MaskedLength(node.Value, DocumentText(node.Element, typedLength + 16));
    }

    /// <summary>A field's document text (text pattern), at most <paramref name="max"/> characters; null when it has none.</summary>
    private static string? DocumentText(AutomationElement el, int max) => UiaNode.Guard(() =>
    {
        if (!el.Patterns.Text.IsSupported) return (string?)null;
        try { return el.Patterns.Text.Pattern.DocumentRange.GetText(max); }
        catch (Exception e) when (e is COMException or InvalidOperationException or UnauthorizedAccessException) { return null; }
    });

    /// <summary>How long the keyboard focus may take to reach the field after it was asked to (a web page moves it a
    /// moment later), before a click puts it there.</summary>
    private static readonly TimeSpan FocusLimit = TimeSpan.FromSeconds(1);

    /// <summary>Types the text into <paramref name="node"/> as Unicode keystrokes, with the focus put on
    /// <paramref name="focusOn"/> (the node or its first part) first. Only once the keyboard receiver is checked,
    /// <paramref name="clear"/> empties the field through its value pattern, so a field that never got the focus keeps
    /// its text, and the keys wait until the field shows the clear (FillCheck.ClearBeforeTyping): a clear that lands
    /// after them wipes them.</summary>
    private void TypeKeys(UiaNode node, UiaNode focusOn, UiOperation op, string text, bool clear, PasswordCount? count)
    {
        UiaNode.Guard(() => focusOn.Element.Focus());
        var wait = new PollingWait(op.Timeout);
        IUiNode? receiver = null;
        bool Focused()
        {
            var r = ReceiverOrNull(op, node);
            receiver = r;
            return r is not null && (focusOn == node || r.Id == focusOn.Id);
        }
        if (!wait.Until(Focused, FocusLimit))
        {
            // UI Automation's focus did not arrive (a web page can ignore it): a click in a text field or one of its parts
            // puts it there, as a person's does. The guard checks what is under the pointer first.
            var ct = UiaNode.Guard(() => focusOn.Element.Properties.ControlType.ValueOrDefault);
            if (ct is not (ControlType.Edit or ControlType.Spinner) || !wait.HasTime)
                throw new RetryableActionException("the target field does not have the keyboard focus");
            MouseAt(focusOn.Element, op, Mouse.Click);
            if (!wait.Until(Focused, FocusLimit))
                throw new RetryableActionException(focusOn == node ? "the target field does not have the keyboard focus" : "the first part of the field does not take the keyboard focus");
        }
        op.Guard(receiver!);
        if (clear)
        {
            // A password field is compared by its count, never by its text; its count once cleared tells whether it
            // can be trusted (PasswordCount).
            string? Shown()
            {
                if (count is null) return node.Value;
                return PasswordLength(node, 0) is { } n ? new string('*', n) : null;
            }
            count?.Before(PasswordLength(node, 0));
            FillCheck.ClearBeforeTyping(Shown, () => TrySetValue(node.Element, ""), wait);
            count?.Empty(PasswordLength(node, 0));
            // The wait may have let the focus move: the receiver is checked again before the first key.
            op.Guard(TypingReceiver(op, node));
        }
        var (fg, focus) = Win32Focus();
        for (var i = 0; i < text.Length; i++)
        {
            if (i > 0 && i % 16 == 0)
            {
                op.Guard(TypingReceiver(op, node));
                (fg, focus) = Win32Focus();
            }
            if (Win32Focus() != (fg, focus)) throw new RetryableActionException("the keyboard focus moved while typing");
            Native.SendUnicode(text[i]);
        }
        Wait.UntilInputIsProcessed();
    }

    /// <summary>The checked keyboard receiver inside the target, or null while the focus is elsewhere or cannot be told.
    /// A policy refusal (the focus in another application's window) is thrown.</summary>
    private IUiNode? ReceiverOrNull(UiOperation op, UiaNode target)
    {
        try { return TypingReceiver(op, target); }
        catch (RetryableActionException) { return null; }
    }

    /// <summary>The first part of a text box made of parts (a spinner inside it, as in a web page's date input), or null.</summary>
    private UiaNode? FirstPart(AutomationElement el)
    {
        var part = UiaNode.Guard(() => el.FindFirst(TreeScope.Children, _automation.ConditionFactory.ByControlType(ControlType.Spinner)));
        return part is null ? null : new UiaNode(_automation, part);
    }

    /// <summary>The keyboard receiver, which for typing must be the target itself or a part of it (an editable combo
    /// box's edit).</summary>
    private IUiNode TypingReceiver(UiOperation op, UiaNode target)
    {
        var receiver = KeyboardReceiver(op);
        var cur = receiver;
        for (var i = 0; i < 4 && cur is not null; i++)
        {
            if (cur.Id == target.Id) return receiver;
            cur = cur.GetParent();
        }
        throw new RetryableActionException("the target field does not have the keyboard focus");
    }

    private static (IntPtr Foreground, IntPtr Focus) Win32Focus()
    {
        var fg = Native.GetForegroundWindow();
        if (fg == IntPtr.Zero) return (IntPtr.Zero, IntPtr.Zero);
        var info = new Native.GUITHREADINFO { cbSize = Marshal.SizeOf<Native.GUITHREADINFO>() };
        return Native.GetGUIThreadInfo(Native.GetWindowThreadProcessId(fg, out _), ref info) ? (fg, info.hwndFocus) : (fg, IntPtr.Zero);
    }

    private static bool TrySetValue(AutomationElement el, string text)
    {
        try
        {
            UiaNode.Guard(() => el.Patterns.Value.Pattern.SetValue(text));
            return true;
        }
        catch (Exception e) when (e is COMException or InvalidOperationException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    /// <summary>A combo box or list for <c>select</c> (Choices.Choose decides; this makes the UI Automation calls).</summary>
    private sealed class UiaChoice(UIA3Automation automation, AutomationElement el) : IChoiceControl
    {
        public bool CanExpand => UiaNode.Guard(() => el.Patterns.ExpandCollapse.IsSupported);

        public bool? IsExpanded => UiaNode.Guard<bool?>(() =>
        {
            try { return el.Patterns.ExpandCollapse.Pattern.ExpandCollapseState.Value is ExpandCollapseState.Expanded or ExpandCollapseState.PartiallyExpanded; }
            catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or InvalidOperationException) { return null; }
        });

        public void Expand() => Detached(() => el.Patterns.ExpandCollapse.Pattern.Expand());

        public void Collapse()
        {
            try { UiaNode.Guard(() => el.Patterns.ExpandCollapse.Pattern.Collapse()); }
            catch (Exception e) when (e is COMException or InvalidOperationException or PatternNotSupportedException or System.ComponentModel.Win32Exception) { }
        }

        public bool TryChoose(string item)
        {
            var cf = automation.ConditionFactory;
            var found = UiaNode.Guard(() => el.FindFirst(TreeScope.Descendants, cf.ByName(item).And(ItemTypes(cf))));
            if (found is null || !UiaNode.Guard(() => found.Patterns.SelectionItem.IsSupported)) return false;
            Detached(() => found.Patterns.SelectionItem.Pattern.Select());
            return true;
        }

        public bool Shows(string item) =>
            SelectedNames(automation, el)?.Contains(item, StringComparer.Ordinal) == true
            || UiaNode.Guard(() => el.Patterns.Value.IsSupported) && ValueOf(el) == item;
    }

    private static FlaUI.Core.Conditions.ConditionBase ItemTypes(FlaUI.Core.Conditions.ConditionFactory cf) =>
        cf.ByControlType(ControlType.ListItem).Or(cf.ByControlType(ControlType.TreeItem)).Or(cf.ByControlType(ControlType.MenuItem));

    /// <summary>
    /// The names of the items a combo box or list shows as selected: its Selection pattern's items, or else its items
    /// that report themselves selected. Null when it reports a selection in neither way.
    /// </summary>
    private static IReadOnlyList<string>? SelectedNames(UIA3Automation automation, AutomationElement el) => UiaNode.Guard<IReadOnlyList<string>?>(() =>
    {
        var p = el.Patterns;
        var names = new List<string>();
        var known = false;
        try
        {
            if (p.Selection.IsSupported)
            {
                known = true;
                foreach (var s in p.Selection.Pattern.Selection.ValueOrDefault ?? []) names.Add(s.Properties.Name.ValueOrDefault ?? "");
                if (names.Count > 0) return names;
            }
            foreach (var item in el.FindAllDescendants(ItemTypes(automation.ConditionFactory)))
            {
                if (!item.Patterns.SelectionItem.IsSupported) continue;
                known = true;
                if (item.Patterns.SelectionItem.Pattern.IsSelected.ValueOrDefault) names.Add(item.Properties.Name.ValueOrDefault ?? "");
            }
        }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or InvalidOperationException) { return null; }
        return known ? names : null;
    });

    /// <summary>The Value pattern's value, or null when it cannot be read.</summary>
    /// <summary>The value, and for a field made of parts (a web page's date input) only once its parts agree with it,
    /// waiting up to the show limit: a value its own parts contradict is never returned, the read fails instead.</summary>
    private static string? AgreedValue(UiaNode node, UiOperation op) =>
        FieldParts.ReadAgreed(() => ValueOf(node.Element), () => node.Parts, PartsTyped.Contains(node.Id), new PollingWait(op.Timeout));

    private static string? ValueOf(AutomationElement el) => UiaNode.Guard<string?>(() =>
    {
        try { return el.Patterns.Value.Pattern.Value.ValueOrDefault; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or UnauthorizedAccessException) { return null; }
    });

    /// <summary>A check box, radio button or toggle button for <c>check</c> (Toggles.SetTo decides).</summary>
    private sealed class UiaToggle(WindowsDesktop desktop, AutomationElement el, UiOperation op) : IToggleControl
    {
        public ToggleValue? State => ToggleOf(el);
        public void Toggle() => Detached(() => el.Patterns.Toggle.Pattern.Toggle());
        public void Click() => desktop.MouseAt(el, op, Mouse.Click);
    }

    /// <summary>The Toggle pattern's state; null when it cannot be read.</summary>
    private static ToggleValue? ToggleOf(AutomationElement el) => UiaNode.Guard<ToggleValue?>(() =>
    {
        try
        {
            return el.Patterns.Toggle.Pattern.ToggleState.Value switch
            {
                ToggleState.On => ToggleValue.On,
                ToggleState.Off => ToggleValue.Off,
                _ => ToggleValue.Indeterminate,
            };
        }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or InvalidOperationException) { return null; }
    });

    /// <summary>Whether a list item or radio button shows as selected; null when it cannot be read.</summary>
    private static bool? IsSelected(AutomationElement el) => UiaNode.Guard<bool?>(() =>
    {
        try { return el.Patterns.SelectionItem.Pattern.IsSelected.Value; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or InvalidOperationException) { return null; }
    });

    private void SetChecked(AutomationElement el, bool on, UiOperation op)
    {
        var p = el.Patterns;
        var wait = new PollingWait(op.Timeout);
        if (p.Toggle.IsSupported)
        {
            Toggles.SetTo(new UiaToggle(this, el, op), on, wait);
            return;
        }
        // A radio button without a toggle state: choosing it checks it; nothing unchecks it.
        if (on && p.SelectionItem.IsSupported)
        {
            if (IsSelected(el) == true) return;
            Detached(() => p.SelectionItem.Pattern.Select());
            if (!wait.Until(() => IsSelected(el) == true, Toggles.SettleLimit))
                throw new RetryableActionException("the option was chosen, and it still does not show as selected");
            return;
        }
        throw RpcErrors.InvalidParamsError("the element cannot be checked or unchecked");
    }

    private void SendKey(AutomationElement el, UiOperation op)
    {
        UiaNode.Guard(() => el.Focus());
        op.Guard(KeyboardReceiver(op));
        Keyboard.TypeSimultaneously(Keys(op.Key!));
        Wait.UntilInputIsProcessed();
    }

    /// <summary>What the control holds (ReadOut.Of decides): a toggle's state, a selection, a number, a value, or a
    /// label's or cell's text.</summary>
    private string Read(UiaNode node, UiOperation op)
    {
        var el = node.Element;
        var p = el.Patterns;
        var ct = node.ControlType;
        var toggle = UiaNode.Guard(() => p.Toggle.IsSupported);
        ToggleValue? state = null;
        if (toggle) state = ToggleOf(el);
        else if (ct == nameof(ControlType.RadioButton) && UiaNode.Guard(() => p.SelectionItem.IsSupported))
        {
            toggle = true;
            state = IsSelected(el) switch { true => ToggleValue.On, false => ToggleValue.Off, null => null };
        }
        var selection = ct is nameof(ControlType.ComboBox) or nameof(ControlType.List) ? SelectedNames(_automation, el) : null;
        double? range = null;
        if (UiaNode.Guard(() => p.RangeValue.IsSupported))
        {
            try { range = UiaNode.Guard(() => p.RangeValue.Pattern.Value.Value); }
            catch (Exception e) when (e is COMException or PropertyNotSupportedException) { }
        }
        var hasValue = UiaNode.Guard(() => p.Value.IsSupported);
        return ReadOut.Of(new ControlReading(ct, node.Name, toggle, state, selection, range, hasValue, hasValue ? AgreedValue(node, op) : null));
    }

    /// <summary>The same rule as a click on a menu: an open element is left open, and one asked to open must show it. A
    /// leaf, or an element whose state cannot be read, is asked to expand as before (a leaf refuses).</summary>
    private static void Expand(AutomationElement el, UiOperation op)
    {
        var p = el.Patterns;
        if (!p.ExpandCollapse.IsSupported) throw RpcErrors.InvalidParamsError("the element cannot expand");
        var ct = UiaNode.Guard(() => el.Properties.ControlType.ValueOrDefault);
        var control = new UiaOpen(el);
        var notOpened = ct is ControlType.MenuItem or ControlType.SplitButton ? Opening.MenuDidNotOpen : Opening.DidNotOpen;
        if (Opening.Open(control, new PollingWait(op.Timeout), notOpened)) return;
        control.Expand();
    }

    /// <summary>An element that opens (ExpandCollapse pattern), for <see cref="Opening.Open"/>.</summary>
    private sealed class UiaOpen(AutomationElement el) : IOpenControl
    {
        public OpenState? State => UiaNode.Guard<OpenState?>(() =>
        {
            try
            {
                return el.Patterns.ExpandCollapse.Pattern.ExpandCollapseState.Value switch
                {
                    ExpandCollapseState.Collapsed => OpenState.Closed,
                    ExpandCollapseState.LeafNode => OpenState.Leaf,
                    _ => OpenState.Open,
                };
            }
            catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or InvalidOperationException) { return null; }
        });

        public void Expand() => Detached(() => el.Patterns.ExpandCollapse.Pattern.Expand());
    }

    /// <summary>
    /// The element that will receive keyboard input, checked after focusing the target: the window manager's foreground
    /// window must be the operation's window (its root), and UI Automation's focused element must belong to the process
    /// that owns the focus window. The process check runs on the window manager's answer too, so a busy provider cannot
    /// hide another application's window.
    /// </summary>
    private IUiNode KeyboardReceiver(UiOperation op)
    {
        var fg = Native.GetForegroundWindow();
        var expected = op.Window is UiaNode w ? w.Handle : op.Window is HwndNode hn ? hn.Handle : IntPtr.Zero;
        var isExpected = expected == IntPtr.Zero
            ? fg != IntPtr.Zero && Native.PidOf(fg) == op.Window.ProcessId
            : fg == expected || Native.GetAncestor(fg, Native.GA_ROOT) == expected;
        var focusHwnd = fg;
        if (fg != IntPtr.Zero)
        {
            var info = new Native.GUITHREADINFO { cbSize = Marshal.SizeOf<Native.GUITHREADINFO>() };
            if (Native.GetGUIThreadInfo(Native.GetWindowThreadProcessId(fg, out _), ref info) && info.hwndFocus != IntPtr.Zero)
                focusHwnd = info.hwndFocus;
            op.Guard(new HwndNode(focusHwnd));
        }
        return KeyboardFocusCheck.Receiver(fg != IntPtr.Zero, isExpected, Native.PidOf(focusHwnd), GetFocusedElement());
    }

    /// <summary>
    /// Runs a pattern call that may open a modal dialog. In-process UI Automation providers (WinForms) answer only
    /// when the dialog closes, so after <see cref="ModalDetach"/> the call is left to finish in the background.
    /// </summary>
    private static void Detached(Action action)
    {
        var task = Task.Run(() =>
        {
            try { action(); }
            catch (ElementNotAvailableException) { /* the element went away because of the action (a closed form) */ }
            catch (COMException e) when (e.HResult == unchecked((int)0x80040201)) { }
        });
        try
        {
            if (!task.Wait(ModalDetach)) return;
        }
        catch (AggregateException e) when (e.InnerException is not null)
        {
            if (e.InnerException is InvalidOperationException or COMException or System.ComponentModel.Win32Exception)
                throw new RetryableActionException("the element refused the action");
            if (e.InnerException is TimeoutException) throw new ElementGoneException("the app did not answer in time", e.InnerException);
            throw e.InnerException;
        }
    }

    private static VirtualKeyShort[] Keys(KeyChord chord)
    {
        var keys = new List<VirtualKeyShort>();
        if (chord.Ctrl) keys.Add((VirtualKeyShort)0x11);
        if (chord.Alt) keys.Add((VirtualKeyShort)0x12);
        if (chord.Shift) keys.Add((VirtualKeyShort)0x10);
        if (chord.Win) keys.Add((VirtualKeyShort)0x5B);
        if (chord.ModifiersOnly) return keys.ToArray();
        keys.Add((VirtualKeyShort)(chord.Key switch
        {
            "Enter" => 0x0D, "Tab" => 0x09, "Escape" => 0x1B, "Space" => 0x20, "Backspace" => 0x08,
            "Delete" => 0x2E, "Insert" => 0x2D, "Home" => 0x24, "End" => 0x23, "PageUp" => 0x21, "PageDown" => 0x22,
            "Left" => 0x25, "Up" => 0x26, "Right" => 0x27, "Down" => 0x28, "Apps" => 0x5D,
            var f when f.Length > 1 && f[0] == 'F' => 0x70 + int.Parse(f.AsSpan(1), System.Globalization.CultureInfo.InvariantCulture) - 1,
            var c => (int)c[0],
        }));
        return keys.ToArray();
    }

    /// <summary>
    /// The window's own pixels through PrintWindow (PW_RENDERFULLCONTENT): never the screen, so whatever overlaps it,
    /// another application's window included, is not in it. Its child windows' processes are listed so the core can refuse
    /// a window that embeds another application's.
    /// </summary>
    public WindowCapture? CaptureWindow(IUiNode window)
    {
        var h = window is UiaNode u ? u.Handle : window is HwndNode hn ? hn.Handle : IntPtr.Zero;
        if (h == IntPtr.Zero) throw new ElementGoneException("the window has no handle");
        if (Native.IsIconic(h) || !Native.IsWindowVisible(h)) return null;
        if (!Native.GetWindowRect(h, out var r)) throw new ElementGoneException("the window's position cannot be read");
        var width = r.Right - r.Left;
        var height = r.Bottom - r.Top;
        if (width <= 0 || height <= 0) return null;
        using var bmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            var hdc = g.GetHdc();
            try
            {
                if (!Native.PrintWindow(h, hdc, Native.PW_RENDERFULLCONTENT)) throw new ElementGoneException("the window could not be drawn");
            }
            finally { g.ReleaseHdc(hdc); }
        }
        var data = bmp.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        var bytes = new byte[width * height * 4];
        try
        {
            for (var y = 0; y < height; y++) Marshal.Copy(data.Scan0 + y * data.Stride, bytes, y * width * 4, width * 4);
        }
        finally { bmp.UnlockBits(data); }
        return new WindowCapture(new PixelRect(r.Left, r.Top, width, height), bytes, Native.ChildWindowProcesses(h), Native.IsDpiScaled(h));
    }

    public PixelRect? GetNativeRect(IUiNode element) => element is UiaNode u ? u.NativeRect : element is HwndNode ? GetWindowRect(element) : null;

    public PixelRect? GetWindowRect(IUiNode window)
    {
        var h = window is UiaNode u ? u.Handle : window is HwndNode hn ? hn.Handle : IntPtr.Zero;
        if (h == IntPtr.Zero || !Native.GetWindowRect(h, out var r)) return null;
        return new PixelRect(r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
    }

    public uint GetClipboardSequenceNumber() => Native.GetClipboardSequenceNumber();

    private readonly TimedCall _clipboard = TimedCall.Clipboard();

    /// <summary>
    /// Reads CF_UNICODETEXT (Windows converts plain and OEM text to it) on a short-lived STA thread of the runner, in
    /// the runner's own interactive session. The clipboard is open only while its owner and sequence number are checked
    /// and the text is copied out; a clipboard another application holds open is a retryable failure. At most
    /// maxChars + 1 characters are copied. Text the owner renders on demand makes GetClipboardData wait for the owner
    /// without a limit: the read has <see cref="TimedCall.ClipboardLimit"/>, then a timeout that is not retried, and no
    /// other read starts while that thread is still waiting (<see cref="TimedCall"/>).
    /// </summary>
    public string? ReadClipboardText(int maxChars, Action<ClipboardState> check) =>
        _clipboard.Run(() => ReadClipboardOnThisThread(maxChars, check));

    public IUiGrid? OpenGrid(IUiNode element) => element is UiaNode node ? UiaGrid.Open(_automation, node) : null;

    /// <summary>How often, and how far apart, the clear tries again while another application holds the clipboard open.</summary>
    private const int ClearAttempts = 10;
    private static readonly TimeSpan ClearRetry = TimeSpan.FromMilliseconds(100);

    /// <summary>
    /// EmptyClipboard on the same one-at-a-time, time-limited thread as the reads (it may wait for the owner window to
    /// answer WM_DESTROYCLIPBOARD). The clipboard is opened with no owner window, so afterwards nothing owns it.
    /// </summary>
    public bool ClearClipboard() => _clipboard.Run(() =>
    {
        for (var attempt = 1; ; attempt++)
        {
            if (Native.OpenClipboard(IntPtr.Zero))
            {
                try { return Native.EmptyClipboard(); }
                finally { Native.CloseClipboard(); }
            }
            if (attempt >= ClearAttempts) return false;
            Thread.Sleep(ClearRetry);
        }
    });

    private static string? ReadClipboardOnThisThread(int maxChars, Action<ClipboardState> check)
    {
        if (!Native.OpenClipboard(IntPtr.Zero)) throw new RetryableActionException("another application holds the clipboard");
        try
        {
            // While the clipboard is open nobody can change it: the owner and the sequence number belong to the text
            // read below. The owner window is the one the copying application passed to OpenClipboard before it
            // emptied the clipboard (a hidden window of the copying process for OLE, WinForms and Chromium-based web
            // views); null when it passed none or that window is gone.
            var owner = Native.GetClipboardOwner();
            int? ownerPid = null;
            if (owner != IntPtr.Zero && Native.GetWindowThreadProcessId(owner, out var pid) != 0 && pid != 0) ownerPid = (int)pid;
            check(new ClipboardState(ownerPid, Native.GetClipboardSequenceNumber()));
            if (!Native.IsClipboardFormatAvailable(Native.CF_UNICODETEXT)) return null;
            var handle = Native.GetClipboardData(Native.CF_UNICODETEXT);
            if (handle == IntPtr.Zero) return null;
            var ptr = Native.GlobalLock(handle);
            if (ptr == IntPtr.Zero) return null;
            try
            {
                var capacity = (long)(Native.GlobalSize(handle).ToUInt64() / 2);
                var limit = (int)Math.Min(capacity, (long)maxChars + 1);
                var length = 0;
                while (length < limit && Marshal.ReadInt16(ptr, length * 2) != 0) length++;
                return Marshal.PtrToStringUni(ptr, length);
            }
            finally
            {
                Native.GlobalUnlock(handle);
            }
        }
        finally
        {
            Native.CloseClipboard();
        }
    }

    private static Point Center(Rectangle r) => new(r.Left + r.Width / 2, r.Top + r.Height / 2);

    private UiaNode? Wrap(IntPtr h)
    {
        try { return new UiaNode(_automation, _automation.FromHandle(h)); }
        // A window whose app is busy is skipped this time; the caller polls again. A busy app shows as a
        // TimeoutException, or as the Win32Exception FlaUI makes of a failed UI Automation call (a WebView2 window
        // while its page builds its accessibility tree, seconds after the app started).
        catch (Exception e) when (e is COMException or ElementNotAvailableException or ArgumentException or TimeoutException or System.ComponentModel.Win32Exception) { return null; }
    }
}
