using System.Globalization;

namespace Rpa.Runner.Core.Ui;

// What check, fill, select, read and the opening of a menu decide, apart from the UI Automation calls that make them
// happen (the Windows driver makes those): a step succeeds only once the control shows the state it asked for, read
// back after the action had time to arrive. An app may apply a change a moment after the call returns (a web page in
// WebView2 does), so every read-back waits for the state, up to a named limit, instead of looking once.

/// <summary>A check box's or toggle button's state, or a radio button's (selected: on).</summary>
public enum ToggleValue
{
    Off,
    On,
    Indeterminate,
}

/// <summary>Waits for a state the control shows, by reading it again and again.</summary>
public interface IUiWait
{
    /// <summary>True as soon as <paramref name="condition"/> holds, false when <paramref name="limit"/> (or the step's
    /// own time) passed first. The condition is read at least once.</summary>
    bool Until(Func<bool> condition, TimeSpan limit);

    /// <summary>True while the step has time left.</summary>
    bool HasTime { get; }
}

/// <summary>
/// Reads the condition every <see cref="PollEvery"/>, never past the step's own time (the budget it is made with), so a
/// wait cannot outlast the step.
/// </summary>
public sealed class PollingWait : IUiWait
{
    /// <summary>How often a state is read while waiting for it.</summary>
    public static readonly TimeSpan PollEvery = TimeSpan.FromMilliseconds(50);

    private readonly TimeProvider _time;
    private readonly Action<TimeSpan> _sleep;
    private readonly DateTimeOffset _deadline;

    public PollingWait(TimeSpan budget, TimeProvider? time = null, Action<TimeSpan>? sleep = null)
    {
        _time = time ?? TimeProvider.System;
        _sleep = sleep ?? (t => Thread.Sleep(t));
        _deadline = _time.GetUtcNow() + budget;
    }

    public bool HasTime => _time.GetUtcNow() < _deadline;

    public bool Until(Func<bool> condition, TimeSpan limit)
    {
        var end = _time.GetUtcNow() + limit;
        if (end > _deadline) end = _deadline;
        while (true)
        {
            if (condition()) return true;
            var left = end - _time.GetUtcNow();
            if (left <= TimeSpan.Zero) return false;
            _sleep(left < PollEvery ? left : PollEvery);
        }
    }
}

/// <summary>A check box, radio button or toggle button as the driver reaches it.</summary>
public interface IToggleControl
{
    /// <summary>The state it shows now; null when it cannot be read.</summary>
    ToggleValue? State { get; }

    /// <summary>UI Automation's Toggle: no mouse, no focus.</summary>
    void Toggle();

    /// <summary>A real click on the control, as a person makes it (the input guard checks what receives it).</summary>
    void Click();
}

/// <summary><c>check</c> and <c>uncheck</c>: reach exactly the state asked for, and say so only after it is seen.</summary>
public static class Toggles
{
    /// <summary>How long a toggle may take to show its new state before it counts as not taken.</summary>
    public static readonly TimeSpan SettleLimit = TimeSpan.FromSeconds(2);

    /// <summary>How long the state must hold after the step changed it: an app that puts the box back at once (a rule
    /// of the form) does so in this time.</summary>
    public static readonly TimeSpan HoldFor = TimeSpan.FromMilliseconds(300);

    /// <summary>The most toggles and clicks one attempt makes: a three-state box needs two from on to off, and one
    /// that did not move is tried once more with a click.</summary>
    public const int MaxMoves = 4;

    /// <summary>
    /// Toggles until the control shows exactly <paramref name="on"/> (an indeterminate box is neither). Before each move
    /// the state is read, and after each the new state is waited for, so a slow control is never toggled twice for one
    /// change. A toggle that does not show within <see cref="SettleLimit"/> is tried the way a person would, with a click.
    /// Once the box shows the state, it must hold it for <see cref="HoldFor"/>, or for <see cref="SettleLimit"/> when a
    /// move was not seen to arrive (that late move would show in this time). Throws
    /// <see cref="RetryableActionException"/> with the state the control shows.
    /// </summary>
    public static void SetTo(IToggleControl control, bool on, IUiWait wait)
    {
        var want = on ? ToggleValue.On : ToggleValue.Off;
        var moves = 0;
        var click = false;
        var unseen = false;
        while (true)
        {
            var state = control.State ?? throw new RetryableActionException("the check box does not report whether it is checked");
            if (state == want)
            {
                if (moves == 0 || !wait.Until(() => control.State != want, unseen ? SettleLimit : HoldFor)) return;
                unseen = false;
                continue;
            }
            if (moves == MaxMoves || !wait.HasTime) throw new RetryableActionException(Stays(state, want, moves));
            if (click) control.Click();
            else control.Toggle();
            moves++;
            if (wait.Until(() => control.State != state, SettleLimit)) continue;
            // The move did not show. It may still arrive late: whatever follows waits for a state that holds.
            unseen = true;
            if (click) throw new RetryableActionException(Stays(state, want, moves));
            click = true;
        }
    }

    internal static string Word(ToggleValue v) => v switch
    {
        ToggleValue.On => "checked",
        ToggleValue.Off => "unchecked",
        _ => "indeterminate (neither checked nor unchecked)",
    };

    private static string Stays(ToggleValue state, ToggleValue want, int moves) =>
        $"the check box shows {Word(state)}, not {Word(want)}, after {moves} {(moves == 1 ? "attempt" : "attempts")} to change it";
}

/// <summary>A combo box or list as the driver reaches it, for <c>select</c>.</summary>
public interface IChoiceControl
{
    /// <summary>Whether it opens and closes (UI Automation's ExpandCollapse).</summary>
    bool CanExpand { get; }

    /// <summary>Whether its list is open now; null when that cannot be read.</summary>
    bool? IsExpanded { get; }

    /// <summary>Opens the list. Throws <see cref="RetryableActionException"/> when the control refuses.</summary>
    void Expand();

    /// <summary>Closes the list; a refusal is ignored.</summary>
    void Collapse();

    /// <summary>Chooses the item with this name if the list holds it now: true when it was chosen, false when there is no
    /// such item yet. Throws <see cref="RetryableActionException"/> when the item refuses.</summary>
    bool TryChoose(string item);

    /// <summary>Whether the control shows this item as selected now.</summary>
    bool Shows(string item);
}

/// <summary><c>select</c>: the item is chosen, and the step succeeds only once the control shows it selected.</summary>
public static class Choices
{
    /// <summary>How long an opened list may take to hold the item (a web page fills its list after it opened).</summary>
    public static readonly TimeSpan ItemLimit = TimeSpan.FromSeconds(3);

    /// <summary>How long a choice may take to show as the control's selection.</summary>
    public static readonly TimeSpan ShowLimit = TimeSpan.FromSeconds(2);

    /// <summary>How long the list may take to close by itself after the choice, before it is closed.</summary>
    public static readonly TimeSpan CloseLimit = TimeSpan.FromMilliseconds(500);

    /// <summary>
    /// Opens the list unless it is open (opening an open list is refused by some controls), waits for the item, chooses
    /// it, waits until the control shows it selected, then makes sure the list is closed (a list left open takes the
    /// next keys). The requested item's name is never in a message: it came from the step.
    /// </summary>
    public static void Choose(IChoiceControl control, string item, IUiWait wait)
    {
        var opened = false;
        if (control.CanExpand && control.IsExpanded != true)
        {
            try { control.Expand(); }
            // Refused: a list that opened anyway, or whose items can be reached closed, still gets its item chosen below.
            catch (RetryableActionException) { }
            opened = true;
        }
        try
        {
            if (!wait.Until(() => control.TryChoose(item), ItemLimit))
                throw new RetryableActionException(control.CanExpand && control.IsExpanded != true
                    ? "the list did not open, and it has no item with the requested name"
                    : "the list has no item with the requested name");
            if (!wait.Until(() => control.Shows(item), ShowLimit))
                throw new RetryableActionException("the item was chosen, and the control still shows another selection");
        }
        finally
        {
            if (control.CanExpand && (opened || control.IsExpanded == true)) Close(control, wait);
        }
    }

    private static void Close(IChoiceControl control, IUiWait wait)
    {
        if (wait.Until(() => control.IsExpanded != true, CloseLimit)) return;
        control.Collapse();
        wait.Until(() => control.IsExpanded != true, CloseLimit);
    }
}

/// <summary>Whether a menu item, split button or other element that opens shows itself open (UI Automation's
/// ExpandCollapse state).</summary>
public enum OpenState
{
    Closed,

    /// <summary>Open, or partly open.</summary>
    Open,

    /// <summary>It has nothing to open (a menu item that runs a command).</summary>
    Leaf,
}

/// <summary>A menu item, split button or other element that opens, as the driver reaches it.</summary>
public interface IOpenControl
{
    /// <summary>The state it shows now; null when it cannot be read.</summary>
    OpenState? State { get; }

    /// <summary>UI Automation's Expand: no mouse. Throws <see cref="RetryableActionException"/> when the control refuses.</summary>
    void Expand();
}

/// <summary>A <c>click</c> on a menu that opens a submenu, and an <c>expand</c>: the step asks for the menu to be open.</summary>
public static class Opening
{
    /// <summary>How long a menu may take to show itself open after it was asked to.</summary>
    public static readonly TimeSpan OpenLimit = TimeSpan.FromSeconds(2);

    /// <summary>The step's failure when a menu item or split button does not open.</summary>
    public const string MenuDidNotOpen = "the menu did not open";

    /// <summary>The step's failure when another element (a tree item, a combo box) does not open.</summary>
    public const string DidNotOpen = "the element did not open";

    /// <summary>
    /// Makes the control open. One that shows itself open is left alone: a mouse click on an open menu closes it, so a
    /// second click on the same menu used to undo the first. One that shows itself closed is asked to open, and the step
    /// succeeds only once it shows itself open within <see cref="OpenLimit"/>; otherwise it throws
    /// <see cref="RetryableActionException"/> with <paramref name="notOpened"/>, and the next attempt finds it open (a late
    /// opening) or asks again. False, with nothing done, when the control has nothing to open or its state cannot be
    /// read: the caller acts as it did before.
    /// </summary>
    public static bool Open(IOpenControl control, IUiWait wait, string notOpened)
    {
        switch (control.State)
        {
            case OpenState.Open:
                return true;
            case OpenState.Closed:
                control.Expand();
                if (!wait.Until(() => control.State == OpenState.Open, OpenLimit)) throw new RetryableActionException(notOpened);
                return true;
            default:
                return false;
        }
    }
}

/// <summary><c>fill</c>: the field must show what was typed, allowing for the control's own formatting.</summary>
public static class FillCheck
{
    /// <summary>How long a field may take to show what was typed or set.</summary>
    public static readonly TimeSpan ShowLimit = TimeSpan.FromMilliseconds(1500);

    /// <summary>Waits until the field shows <paramref name="typed"/>; false when it does not within <see cref="ShowLimit"/>.</summary>
    public static bool WaitShows(Func<string?> read, string typed, IUiWait wait, CultureInfo culture) =>
        wait.Until(() => Shows(typed, read(), culture), ShowLimit);

    /// <summary>
    /// Whether a field that shows <paramref name="shown"/> holds <paramref name="typed"/>: the same text, or the same
    /// text as the control formats it (line ends, surrounding spaces, letter case, a mask's separators), the same number
    /// (<c>03</c> shows as <c>3</c>), or the same date (<c>03152026</c> or <c>2026-03-15</c> shows as <c>3/15/2026</c>), read
    /// in ISO form or in <paramref name="culture"/>, the culture of the machine the app runs on.
    /// </summary>
    public static bool Shows(string typed, string? shown, CultureInfo culture)
    {
        if (shown is null) return false;
        if (shown == typed) return true;
        var t = Normalize(typed);
        var s = Normalize(shown);
        if (string.Equals(t, s, StringComparison.OrdinalIgnoreCase)) return true;
        if (t.Length == 0 || s.Length == 0) return false;
        // A mask adds its separators to what was typed: (555) 123-4567 for 5551234567.
        if (t.All(char.IsLetterOrDigit) && string.Equals(t, new string(s.Where(char.IsLetterOrDigit).ToArray()), StringComparison.OrdinalIgnoreCase)) return true;
        if (Number(t, culture, typed: true) is { } tn && Number(s, culture, typed: false) is { } sn && tn == sn) return true;
        return Date(t, culture) is { } td && Date(s, culture) is { } sd && td == sd;
    }

    /// <summary>
    /// What the field shows instead, without the text of either (what was typed may be a secret, and part of it may be
    /// in the field): one sentence for the step's failure.
    /// </summary>
    public static string Mismatch(string typed, string? shown) =>
        shown is null ? "the field's value cannot be read back, so what it holds cannot be confirmed"
        : typed.Length == 0 ? $"the field still holds {Chars(shown.Length)} after it was cleared"
        : shown.Length == 0 ? $"the field is empty after {Chars(typed.Length)} were typed into it"
        : typed.StartsWith(shown, StringComparison.Ordinal) ? $"the field holds only the first {Chars(shown.Length)} of the {typed.Length} typed"
        : $"the field does not show what was typed: it holds {Chars(shown.Length)} where {typed.Length} were typed";

    private static string Chars(int n) => n == 1 ? "1 character" : $"{n} characters";

    /// <summary>
    /// Empties a field before the keys go out, and waits until the field shows it: a web page (WebView2, Chromium)
    /// applies a value set through UI Automation a moment after the call returns, so a clear that is still on its way
    /// wipes the keys typed behind it. A field that reads empty is not cleared; one that cannot be read (null) is
    /// cleared without a wait. <paramref name="read"/> is what the field shows (a password field: its masks).
    /// </summary>
    public static void ClearBeforeTyping(Func<string?> read, Action clear, IUiWait wait)
    {
        var before = read();
        if (before is { Length: 0 }) return;
        clear();
        if (before is not null) wait.Until(() => read() is { } now && now != before, ShowLimit);
    }

    /// <summary>
    /// How many characters a password field shows, from the masks it draws in their place (bullets, one character
    /// repeated), never from its text: the larger count of its value and its document text. 0 when its document text
    /// shows it empty; null when neither shows a mask (WPF's value is always empty, so an empty value alone tells nothing).
    /// U+FFFC (an embedded object, what a web page's empty field holds) is not a character of the field.
    /// </summary>
    public static int? MaskedLength(string? value, string? text)
    {
        var v = Masks(value);
        var t = Masks(text);
        if (v > 0 || t > 0) return Math.Max(v ?? 0, t ?? 0);
        return t;
    }

    private static int? Masks(string? s)
    {
        if (s is null) return null;
        s = s.Replace("￼", "", StringComparison.Ordinal);
        if (s.Length == 0) return 0;
        var mask = s[0];
        if (char.IsLetterOrDigit(mask) || char.IsWhiteSpace(mask)) return null;
        foreach (var c in s)
            if (c != mask) return null;
        return s.Length;
    }

    /// <summary>A Win32 edit (also WinForms' and a rich edit): its window text length can be asked without its text.</summary>
    public static bool IsWin32Edit(string className) =>
        className.Equals("Edit", StringComparison.OrdinalIgnoreCase) ||
        className.StartsWith("WindowsForms10.EDIT.", StringComparison.OrdinalIgnoreCase) ||
        className.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase);

    /// <summary>The step's failure when a password field does not show the fill: it names neither the password nor its
    /// length, nor what the field holds.</summary>
    public const string PasswordNotTaken = "the password field did not take the typed text";

    /// <summary>What the runner's log says of a password fill (neither the password nor its length).</summary>
    public const string PasswordConfirmedNote = "password field: as many characters as were typed";

    /// <inheritdoc cref="PasswordConfirmedNote"/>
    public const string PasswordNotConfirmableNote = "password field: shows no count, fill not confirmed";

    /// <inheritdoc cref="PasswordConfirmedNote"/>
    public const string PasswordUntrustedNote = "password field: its count does not follow the typing, fill not confirmed";

    private static string Normalize(string s) => s.ReplaceLineEndings("\n").Trim();

    /// <summary>
    /// The number a text reads as, in the culture or else in the invariant culture. What was typed counts only where its
    /// group separators stand where that culture puts them (<c>1,000</c>, <c>12,345.60</c>): the parser accepts a group
    /// separator anywhere, so <c>1,5</c> would read as 15 and a field that dropped the comma would pass with a tenfold
    /// error. What the field shows may group freely (the control adds the grouping).
    /// </summary>
    private static decimal? Number(string s, CultureInfo culture, bool typed)
    {
        foreach (var c in new[] { culture, CultureInfo.InvariantCulture })
            if ((!typed || WellGrouped(s, c.NumberFormat)) && decimal.TryParse(s, NumberStyles.Number, c, out var d)) return d;
        return null;
    }

    /// <summary>True when the text has no group separator, or has its groups of the sizes the culture uses (counted from
    /// the decimal separator leftwards; the leftmost group may be shorter).</summary>
    internal static bool WellGrouped(string s, NumberFormatInfo nf)
    {
        var sep = nf.NumberGroupSeparator;
        if (string.IsNullOrEmpty(sep) || !s.Contains(sep, StringComparison.Ordinal)) return true;
        var dot = s.IndexOf(nf.NumberDecimalSeparator, StringComparison.Ordinal);
        var whole = (dot < 0 ? s : s[..dot]).Trim().TrimStart(("+-" + nf.NegativeSign + nf.PositiveSign).ToCharArray());
        var groups = whole.Split(sep);
        var sizes = nf.NumberGroupSizes is { Length: > 0 } g ? g : [3];
        var size = sizes[0];
        for (var i = groups.Length - 1; i >= 0; i--)
        {
            var k = groups.Length - 1 - i;
            if (k < sizes.Length && sizes[k] > 0) size = sizes[k];
            var leftmost = i == 0;
            if (groups[i].Length == 0 || !groups[i].All(char.IsAsciiDigit)) return false;
            if (leftmost ? groups[i].Length > size : groups[i].Length != size) return false;
        }
        return true;
    }

    private static readonly string[] IsoForms = ["yyyy-MM-dd", "yyyy-MM-ddTHH:mm", "yyyy-MM-ddTHH:mm:ss", "yyyy-MM-dd HH:mm", "yyyy-MM-dd HH:mm:ss"];

    private static DateTime? Date(string s, CultureInfo culture)
    {
        if (DateTime.TryParseExact(s, IsoForms, CultureInfo.InvariantCulture, DateTimeStyles.None, out var d)) return d;
        // Only digits: the culture's day, month and year order without separators, as typed into a date field's parts.
        if (s.Length == 8 && s.All(char.IsAsciiDigit))
            return DateTime.TryParseExact(s, [DigitsForm(culture), "yyyyMMdd"], CultureInfo.InvariantCulture, DateTimeStyles.None, out d) ? d : null;
        // A text with no separator at all is not read as a date (a number is not a date).
        if (s.All(char.IsLetterOrDigit)) return null;
        return DateTime.TryParse(s, culture, DateTimeStyles.AllowWhiteSpaces, out d) ? d : null;
    }

    /// <summary>The culture's short date order as digits only: <c>MMddyyyy</c> for US English, <c>ddMMyyyy</c> for German.</summary>
    internal static string DigitsForm(CultureInfo culture)
    {
        var order = new List<char>();
        foreach (var c in culture.DateTimeFormat.ShortDatePattern)
            if (c is 'd' or 'M' or 'y' && !order.Contains(c)) order.Add(c);
        if (order.Count != 3) return "MMddyyyy";
        return string.Concat(order.Select(c => c switch { 'd' => "dd", 'M' => "MM", _ => "yyyy" }));
    }
}

/// <summary>What a password field showed after a fill (<see cref="PasswordCount"/>).</summary>
public enum PasswordFill
{
    /// <summary>It shows as many characters as were typed, and its count is trusted.</summary>
    Confirmed,

    /// <summary>It shows nothing to count by, so the fill is taken as done once every character went to it.</summary>
    NotConfirmable,

    /// <summary>Its count cannot be trusted (not 0 while empty, or it did not follow the typing): the fill is taken as
    /// done, as for a field that shows no count.</summary>
    Untrusted,

    /// <summary>Not yet the count typed (the text is set directly next), or, at the last check, a field that counts
    /// shows itself empty after text was typed into it: the step fails.</summary>
    NotTaken,
}

/// <summary>
/// The count of a password field over one fill, from what it shows without its text (masks, a window text length).
/// The count is trusted only when the field showed 0 while it was empty (after the clear) and the count changed with
/// the typing; a control that draws its own number of masks (the same empty and filled, or a fixed number once it
/// holds anything) is never failed for it. A trusted count must equal the number of characters typed. At the last
/// check (after the direct set) the step fails only when the field shows itself empty after it showed a count of its
/// content in this fill: a count that still differs and is not 0 cannot be told from a control's own number of masks.
/// </summary>
public sealed class PasswordCount(string typed)
{
    private readonly string _typed = typed;
    private readonly int _elements = new StringInfo(typed).LengthInTextElements;
    private bool _zeroWhenEmpty;
    private bool _counted;

    /// <summary>What the field showed before the clear.</summary>
    public void Before(int? n)
    {
        if (n > 0) _counted = true;
    }

    /// <summary>What the field shows once cleared, before the first key.</summary>
    public void Empty(int? n)
    {
        if (n == 0) _zeroWhenEmpty = true;
    }

    /// <summary>Waits up to <see cref="FillCheck.ShowLimit"/> for the typed count. <paramref name="last"/>: no direct set
    /// follows.</summary>
    public PasswordFill Wait(Func<int?> shown, IUiWait wait, bool last)
    {
        if (!_zeroWhenEmpty) return shown() is null ? PasswordFill.NotConfirmable : PasswordFill.Untrusted;
        int? n = null;
        var confirmed = wait.Until(() =>
        {
            n = shown();
            if (n > 0) _counted = true;
            return n is null || Matches(n.Value);
        }, FillCheck.ShowLimit);
        if (n is null) return PasswordFill.NotConfirmable;
        if (confirmed) return PasswordFill.Confirmed;
        if (!last) return PasswordFill.NotTaken;
        return n == 0 && _typed.Length > 0 && _counted ? PasswordFill.NotTaken : PasswordFill.Untrusted;
    }

    private bool Matches(int n) => n == _typed.Length || n == _elements;
}

/// <summary>One part of a field made of parts (a <c>Spinner</c> inside a web page's date input), as its range value
/// shows it: its number and its bounds; null where it gives none.</summary>
public sealed record FieldPart(double? Value, double? Minimum, double? Maximum);

/// <summary>Whether a field's value agrees with what its parts show (<see cref="FieldParts.Compare"/>).</summary>
public enum PartsAgreement
{
    /// <summary>The field has no parts.</summary>
    NoParts,

    /// <summary>The value is the one its parts show.</summary>
    Agree,

    /// <summary>The value is not the one its parts show (a web page's date input keeps the value set through UI
    /// Automation, and does not follow digits typed into its parts).</summary>
    Disagree,

    /// <summary>The parts are not known to make up the value (anything but a date: day, month and year).</summary>
    Unknown,
}

/// <summary>
/// A field made of parts, a web page's <c>&lt;input type="date"&gt;</c>: its value (<c>2026-03-15</c>, or empty) is
/// checked against its parts, which follow the page. The parts are told apart by their bounds, not by their order or
/// names (both depend on the language): a month runs from 1 to 12, a day from 1 to 31, a year from 1 to at least 9999.
/// A part outside its bounds (0) is empty, and so is the field's value.
/// </summary>
public static class FieldParts
{
    /// <summary>The step's failure when the value and the parts still disagree: the value is not returned.</summary>
    public const string Disagree = "the field's value and its parts disagree, so the value was not returned";

    /// <summary>The date the parts show (<c>yyyy-MM-dd</c>), an empty text when a part is empty, null when the parts are
    /// not a date's three parts or do not make a date.</summary>
    public static string? DateOf(IReadOnlyList<FieldPart> parts)
    {
        if (parts.Count != 3) return null;
        FieldPart? month = null, day = null, year = null;
        foreach (var p in parts)
        {
            if (p.Minimum != 1 || p.Maximum is not { } max) return null;
            if (max == 12 && month is null) month = p;
            else if (max == 31 && day is null) day = p;
            else if (max >= 9999 && year is null) year = p;
            else return null;
        }
        if (month is null || day is null || year is null) return null;
        if (Number(month) is not { } m || Number(day) is not { } d || Number(year) is not { } y) return "";
        if (y > 9999 || d > DateTime.DaysInMonth(y, m)) return null;
        return new DateTime(y, m, d).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    }

    /// <summary>A part's whole number within its bounds; null when it is empty (out of its bounds) or not a whole number.</summary>
    private static int? Number(FieldPart p) =>
        p.Value is { } v && v == Math.Floor(v) && v >= p.Minimum && v <= p.Maximum ? (int)v : null;

    /// <summary>Whether <paramref name="value"/> is what <paramref name="parts"/> show.</summary>
    public static PartsAgreement Compare(string? value, IReadOnlyList<FieldPart> parts)
    {
        if (parts.Count == 0) return PartsAgreement.NoParts;
        if (DateOf(parts) is not { } shown) return PartsAgreement.Unknown;
        return value is not null && string.Equals(value.Trim(), shown, StringComparison.Ordinal) ? PartsAgreement.Agree : PartsAgreement.Disagree;
    }

    /// <summary>Whether a field's value may be returned: its parts agree with it, it has none, or their mapping is
    /// unknown and none of them was typed into lately (<paramref name="typed"/>): typed parts make a value that does not
    /// follow them likely, and an unknown mapping cannot tell.</summary>
    public static bool MayReturn(PartsAgreement agreement, bool typed) =>
        agreement is PartsAgreement.Agree or PartsAgreement.NoParts || (agreement == PartsAgreement.Unknown && !typed);

    /// <summary>A <c>read</c> of a field's value: waits up to <see cref="FillCheck.ShowLimit"/> for its parts to agree
    /// with it (<see cref="MayReturn"/>), and otherwise fails with <see cref="Disagree"/>, without the value.</summary>
    public static string? ReadAgreed(Func<string?> value, Func<IReadOnlyList<FieldPart>> parts, bool typed, IUiWait wait)
    {
        string? v = null;
        if (!wait.Until(() =>
            {
                v = value();
                return MayReturn(Compare(v, parts()), typed);
            }, FillCheck.ShowLimit))
            throw new RetryableActionException(Disagree);
        return v;
    }
}

/// <summary>What the driver could read of an element for a <c>read</c> step.</summary>
/// <param name="ControlType">UI Automation's control type (CheckBox, ComboBox, Edit, ...).</param>
/// <param name="Name">Its name (for a label, a cell or a button, its text).</param>
/// <param name="HasToggle">It has a toggle state (Toggle pattern, or a radio button's selection).</param>
/// <param name="Toggle">That state; null when it cannot be read.</param>
/// <param name="Selection">The names of the items it shows as selected; null when it has no selection.</param>
/// <param name="Range">Its number (RangeValue pattern); null when it has none.</param>
/// <param name="HasValue">It has a value (Value pattern).</param>
/// <param name="Value">That value; null when it cannot be read.</param>
public sealed record ControlReading(
    string ControlType,
    string Name,
    bool HasToggle,
    ToggleValue? Toggle,
    IReadOnlyList<string>? Selection,
    double? Range,
    bool HasValue,
    string? Value);

/// <summary><c>read</c>: the state or the value a control holds, never its label in their place.</summary>
public static class ReadOut
{
    private static readonly HashSet<string> Toggleable = new(StringComparer.Ordinal) { "CheckBox", "RadioButton", "Button" };
    private static readonly HashSet<string> Choosers = new(StringComparer.Ordinal) { "ComboBox", "List" };
    private static readonly HashSet<string> Ranges = new(StringComparer.Ordinal) { "Slider", "Spinner", "ProgressBar", "ScrollBar" };

    /// <summary>
    /// A check box, radio button or toggle button reads <c>on</c>, <c>off</c> or <c>indeterminate</c>; a combo box or list
    /// the selected item's name (several joined by ", ", none an empty text); a slider or spinner its number; a text field
    /// its value, empty when it is empty. Anything else reads its value, or its name when it has no value (a label, a
    /// cell). Throws <see cref="RetryableActionException"/> when the control has nothing of that to read.
    /// </summary>
    public static string Of(ControlReading r)
    {
        if (r.ControlType is "CheckBox" or "RadioButton" || (r.HasToggle && Toggleable.Contains(r.ControlType)))
        {
            if (r.Toggle is not { } t)
                throw new RetryableActionException($"the {Word(r.ControlType)} does not report whether it is {(r.ControlType == "RadioButton" ? "selected" : "checked")}");
            return t switch { ToggleValue.On => "on", ToggleValue.Off => "off", _ => "indeterminate" };
        }
        if (Choosers.Contains(r.ControlType) && (r.Selection is not null || r.HasValue))
        {
            if (r.Selection is { Count: > 0 } s) return string.Join(", ", s);
            if (!string.IsNullOrEmpty(r.Value)) return r.Value;
            if (r.HasValue && r.Value is null && r.Selection is null)
                throw new RetryableActionException($"the {Word(r.ControlType)}'s selection cannot be read");
            return "";
        }
        if (Ranges.Contains(r.ControlType) && r.Range is { } n) return n.ToString(CultureInfo.InvariantCulture);
        if (r.ControlType == "Edit" && r.HasValue)
            return r.Value ?? throw new RetryableActionException("the text box's value cannot be read");
        if (!string.IsNullOrEmpty(r.Value)) return r.Value;
        if (!string.IsNullOrEmpty(r.Name)) return r.Name;
        throw new RetryableActionException($"the {Word(r.ControlType)} shows no text, value or state to read");
    }

    private static string Word(string controlType) => controlType switch
    {
        "CheckBox" => "check box",
        "RadioButton" => "radio button",
        "ComboBox" => "combo box",
        "Edit" => "text box",
        "Text" => "label",
        _ => "element",
    };
}
