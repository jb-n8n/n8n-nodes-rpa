using System.Globalization;
using Microsoft.Extensions.Time.Testing;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Core.Tests;

/// <summary>
/// check, uncheck, select, fill and read report a success only when the control shows it (#120, #121, #122, #138). The
/// controls here change state a while after the call, as a web page in WebView2 does, on a fake clock the waits advance.
/// </summary>
public sealed class ControlStateTests
{
    private readonly FakeTimeProvider _clock = new(DateTimeOffset.Parse("2026-12-03T10:00:00Z"));

    private PollingWait Wait(int budgetMs = 10_000) => new(TimeSpan.FromMilliseconds(budgetMs), _clock, t => _clock.Advance(t));

    /// <summary>A box whose toggle shows after <see cref="Delay"/>, cycling off, on (and indeterminate when three-state).</summary>
    private sealed class SlowBox(FakeTimeProvider clock) : IToggleControl
    {
        private readonly List<(DateTimeOffset At, Action Change)> _pending = [];
        private ToggleValue _state;

        public TimeSpan Delay { get; set; } = TimeSpan.FromMilliseconds(300);
        public TimeSpan ClickDelay { get; set; }
        public bool ThreeState { get; set; }
        public bool ToggleIgnored { get; set; }
        public bool ClickIgnored { get; set; }
        public bool Unreadable { get; set; }
        public int Toggles { get; private set; }
        public int Clicks { get; private set; }

        public ToggleValue Now { set => _state = value; }

        public ToggleValue? State
        {
            get
            {
                foreach (var p in _pending.Where(p => p.At <= clock.GetUtcNow()).ToList())
                {
                    p.Change();
                    _pending.Remove(p);
                }
                return Unreadable ? null : _state;
            }
        }

        private void Next() => _state = _state switch
        {
            ToggleValue.Off => ToggleValue.On,
            ToggleValue.On => ThreeState ? ToggleValue.Indeterminate : ToggleValue.Off,
            _ => ToggleValue.Off,
        };

        public void Toggle()
        {
            Toggles++;
            if (!ToggleIgnored) _pending.Add((clock.GetUtcNow() + Delay, Next));
        }

        public void Click()
        {
            Clicks++;
            if (!ClickIgnored) _pending.Add((clock.GetUtcNow() + ClickDelay, Next));
        }
    }

    [Fact]
    public void Check_on_a_box_that_shows_its_toggle_late_toggles_once_and_ends_checked()
    {
        // #120: the runner toggled again while the state still read as before, and a slow box ended unchecked.
        var box = new SlowBox(_clock);
        Toggles.SetTo(box, true, Wait());
        Assert.Equal(ToggleValue.On, box.State);
        Assert.Equal(1, box.Toggles);
        Assert.Equal(0, box.Clicks);
    }

    [Fact]
    public void Uncheck_on_a_slow_box_ends_unchecked()
    {
        var box = new SlowBox(_clock) { Now = ToggleValue.On };
        Toggles.SetTo(box, false, Wait());
        Assert.Equal(ToggleValue.Off, box.State);
        Assert.Equal(1, box.Toggles);
    }

    [Fact]
    public void A_box_already_in_the_state_is_left_alone()
    {
        var box = new SlowBox(_clock) { Now = ToggleValue.On };
        Toggles.SetTo(box, true, Wait());
        Assert.Equal(0, box.Toggles + box.Clicks);
    }

    [Fact]
    public void Uncheck_on_a_three_state_box_passes_indeterminate_and_ends_unchecked()
    {
        // #120: indeterminate counted as unchecked, so uncheck reported success on it.
        var box = new SlowBox(_clock) { ThreeState = true, Now = ToggleValue.On };
        Toggles.SetTo(box, false, Wait());
        Assert.Equal(ToggleValue.Off, box.State);
        Assert.Equal(2, box.Toggles);
    }

    [Fact]
    public void Uncheck_on_an_indeterminate_box_ends_unchecked_and_check_ends_checked()
    {
        var box = new SlowBox(_clock) { ThreeState = true, Now = ToggleValue.Indeterminate };
        Toggles.SetTo(box, false, Wait());
        Assert.Equal(ToggleValue.Off, box.State);
        box.Now = ToggleValue.Indeterminate;
        Toggles.SetTo(box, true, Wait());
        Assert.Equal(ToggleValue.On, box.State);
    }

    [Fact]
    public void A_toggle_that_does_not_move_is_followed_by_one_click()
    {
        var box = new SlowBox(_clock) { ToggleIgnored = true };
        Toggles.SetTo(box, true, Wait());
        Assert.Equal(ToggleValue.On, box.State);
        Assert.Equal((1, 1), (box.Toggles, box.Clicks));
    }

    [Fact]
    public void A_toggle_that_arrives_after_the_click_is_not_left_undoing_it()
    {
        // The toggle shows after the settle limit, so a click follows; then the late toggle undoes the click. The step
        // sees the box leave the wanted state while it waits for it to hold, and sets it again.
        var box = new SlowBox(_clock) { Delay = Toggles.SettleLimit + TimeSpan.FromMilliseconds(500) };
        Toggles.SetTo(box, true, Wait());
        Assert.Equal(ToggleValue.On, box.State);
        _clock.Advance(TimeSpan.FromSeconds(10));
        Assert.Equal(ToggleValue.On, box.State);
        Assert.Equal((1, 2), (box.Toggles, box.Clicks));
    }

    [Fact]
    public void A_box_that_takes_neither_toggle_nor_click_fails_with_the_state_it_shows()
    {
        var box = new SlowBox(_clock) { ToggleIgnored = true, ClickIgnored = true };
        var e = Assert.Throws<RetryableActionException>(() => Toggles.SetTo(box, true, Wait()));
        Assert.Equal("the check box shows unchecked, not checked, after 2 attempts to change it", e.Message);
    }

    [Fact]
    public void A_box_that_keeps_going_back_fails_after_the_most_moves()
    {
        // An app that puts the box back a moment after each change: never a success, and a bounded number of moves.
        var stubborn = new Stubborn(_clock);
        var e = Assert.Throws<RetryableActionException>(() => Toggles.SetTo(stubborn, true, Wait()));
        Assert.Equal($"the check box shows unchecked, not checked, after {Toggles.MaxMoves} attempts to change it", e.Message);
        Assert.Equal(Toggles.MaxMoves, stubborn.Moves);
    }

    /// <summary>Shows checked for a moment after every move, then unchecked again.</summary>
    private sealed class Stubborn(FakeTimeProvider clock) : IToggleControl
    {
        private DateTimeOffset _onUntil;
        public int Moves { get; private set; }
        public ToggleValue? State => clock.GetUtcNow() < _onUntil ? ToggleValue.On : ToggleValue.Off;
        public void Toggle() => Move();
        public void Click() => Move();

        private void Move()
        {
            Moves++;
            _onUntil = clock.GetUtcNow() + TimeSpan.FromMilliseconds(100);
        }
    }

    [Fact]
    public void A_box_whose_state_cannot_be_read_is_not_toggled()
    {
        var box = new SlowBox(_clock) { Unreadable = true };
        var e = Assert.Throws<RetryableActionException>(() => Toggles.SetTo(box, true, Wait()));
        Assert.Equal("the check box does not report whether it is checked", e.Message);
        Assert.Equal(0, box.Toggles + box.Clicks);
    }

    [Fact]
    public void A_step_with_no_time_left_does_not_toggle()
    {
        var box = new SlowBox(_clock);
        Assert.Throws<RetryableActionException>(() => Toggles.SetTo(box, true, Wait(0)));
        Assert.Equal(0, box.Toggles);
    }

    /// <summary>A web page's select: its items show a while after it opens; a choice shows a while after it is made.</summary>
    private sealed class SlowList(FakeTimeProvider clock, params string[] items) : IChoiceControl
    {
        private readonly string[] _items = items;
        private readonly FakeTimeProvider _clock = clock;
        private DateTimeOffset? _itemsAt;
        private (DateTimeOffset At, string Item)? _choice;
        private bool _expanded;

        public string Selected { get; set; } = items[0];
        public TimeSpan ItemsDelay { get; set; } = TimeSpan.FromMilliseconds(400);
        public TimeSpan ChoiceDelay { get; set; } = TimeSpan.FromMilliseconds(200);
        public bool ItemsWhileClosed { get; set; }
        public bool ExpandRefused { get; set; }
        public bool OpensOnRefusal { get; set; }
        public bool ClosesAfterChoice { get; set; } = true;
        public bool IgnoresChoice { get; set; }
        public bool CanExpand { get; set; } = true;
        public int Expands { get; private set; }
        public int Collapses { get; private set; }
        public int Chosen { get; private set; }

        public bool Open
        {
            set
            {
                _expanded = value;
                _itemsAt = _clock.GetUtcNow();
            }
        }

        public bool? IsExpanded => _expanded;

        public void Expand()
        {
            Expands++;
            if (ExpandRefused)
            {
                if (OpensOnRefusal) Open = true;
                throw new RetryableActionException("the element refused the action");
            }
            _expanded = true;
            _itemsAt = _clock.GetUtcNow() + ItemsDelay;
        }

        public void Collapse()
        {
            Collapses++;
            _expanded = false;
        }

        public bool TryChoose(string item)
        {
            var listed = ItemsWhileClosed || (_expanded && _itemsAt <= _clock.GetUtcNow());
            if (!listed || !_items.Contains(item)) return false;
            Chosen++;
            if (!IgnoresChoice) _choice = (_clock.GetUtcNow() + ChoiceDelay, item);
            if (ClosesAfterChoice) _expanded = false;
            return true;
        }

        public bool Shows(string item)
        {
            if (_choice is { } c && c.At <= _clock.GetUtcNow()) Selected = c.Item;
            return Selected == item;
        }
    }

    [Fact]
    public void Select_waits_for_the_items_of_a_list_that_fills_after_it_opened()
    {
        // #138: the item was looked for once, right after the list was asked to open.
        var list = new SlowList(_clock, "Active", "Paused", "Closed");
        Choices.Choose(list, "Paused", Wait());
        Assert.Equal("Paused", list.Selected);
        Assert.Equal((1, 1), (list.Expands, list.Chosen));
        Assert.False(list.IsExpanded);
        Assert.Equal(0, list.Collapses);
    }

    [Fact]
    public void Select_closes_a_list_that_stays_open_after_the_choice()
    {
        var list = new SlowList(_clock, "Active", "Paused") { ClosesAfterChoice = false };
        Choices.Choose(list, "Paused", Wait());
        Assert.False(list.IsExpanded);
        Assert.Equal(1, list.Collapses);
    }

    [Fact]
    public void Select_does_not_open_a_list_that_is_open_and_still_closes_it()
    {
        // #138: opening an open list is refused ("the element refused the action") on every attempt.
        var list = new SlowList(_clock, "Active", "Paused") { ExpandRefused = true, ClosesAfterChoice = false, Open = true };
        Choices.Choose(list, "Paused", Wait());
        Assert.Equal(0, list.Expands);
        Assert.Equal("Paused", list.Selected);
        Assert.False(list.IsExpanded);
    }

    [Fact]
    public void Select_goes_on_when_opening_is_refused_and_the_items_can_be_reached()
    {
        var refusedButOpen = new SlowList(_clock, "Active", "Paused") { ExpandRefused = true, OpensOnRefusal = true };
        Choices.Choose(refusedButOpen, "Paused", Wait());
        Assert.Equal("Paused", refusedButOpen.Selected);

        var closedItems = new SlowList(_clock, "Active", "Paused") { ExpandRefused = true, ItemsWhileClosed = true };
        Choices.Choose(closedItems, "Paused", Wait());
        Assert.Equal("Paused", closedItems.Selected);
    }

    [Fact]
    public void Select_of_an_item_the_list_does_not_have_fails_without_naming_it()
    {
        var list = new SlowList(_clock, "Active", "Paused") { ClosesAfterChoice = false };
        var e = Assert.Throws<RetryableActionException>(() => Choices.Choose(list, "Archived 2025", Wait()));
        Assert.Equal("the list has no item with the requested name", e.Message);
        Assert.False(list.IsExpanded);

        var shut = new SlowList(_clock, "Active", "Paused") { ExpandRefused = true };
        e = Assert.Throws<RetryableActionException>(() => Choices.Choose(shut, "Paused", Wait()));
        Assert.Equal("the list did not open, and it has no item with the requested name", e.Message);
    }

    [Fact]
    public void Select_that_the_control_does_not_show_is_not_a_success()
    {
        var list = new SlowList(_clock, "Active", "Paused") { IgnoresChoice = true, ClosesAfterChoice = false };
        var e = Assert.Throws<RetryableActionException>(() => Choices.Choose(list, "Paused", Wait()));
        Assert.Equal("the item was chosen, and the control still shows another selection", e.Message);
        Assert.False(list.IsExpanded);
    }

    [Fact]
    public void Select_on_a_list_that_does_not_open_chooses_its_item()
    {
        var list = new SlowList(_clock, "North", "South") { CanExpand = false, ItemsWhileClosed = true };
        Choices.Choose(list, "South", Wait());
        Assert.Equal("South", list.Selected);
        Assert.Equal(0, list.Expands + list.Collapses);
    }

    /// <summary>A menu that shows itself open a while after it was asked to (an app still busy with the step before), or
    /// never.</summary>
    private sealed class SlowMenu(FakeTimeProvider clock) : IOpenControl
    {
        private DateTimeOffset? _opensAt;

        public OpenState Now { get; set; } = OpenState.Closed;
        public TimeSpan Delay { get; set; } = TimeSpan.FromMilliseconds(300);
        public bool ExpandIgnored { get; set; }
        public bool Unreadable { get; set; }
        public int Expands { get; private set; }

        public OpenState? State
        {
            get
            {
                if (_opensAt is { } at && at <= clock.GetUtcNow())
                {
                    Now = OpenState.Open;
                    _opensAt = null;
                }
                return Unreadable ? null : Now;
            }
        }

        public void Expand()
        {
            Expands++;
            if (!ExpandIgnored) _opensAt = clock.GetUtcNow() + Delay;
        }
    }

    [Fact]
    public void A_click_on_a_closed_menu_opens_it_and_succeeds_once_it_shows_open()
    {
        var menu = new SlowMenu(_clock);
        Assert.True(Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal(OpenState.Open, menu.State);
        Assert.Equal(1, menu.Expands);
    }

    [Fact]
    public void A_second_click_on_an_open_menu_leaves_it_open()
    {
        // A repaired version clicked Reports twice, then waited for its item: the second click closed the menu.
        var menu = new SlowMenu(_clock);
        Assert.True(Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        Assert.True(Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal(OpenState.Open, menu.State);
        Assert.Equal(1, menu.Expands);

        var open = new SlowMenu(_clock) { Now = OpenState.Open };
        Assert.True(Opening.Open(open, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal(0, open.Expands);
    }

    [Fact]
    public void A_menu_that_does_not_open_fails_the_step_instead_of_succeeding()
    {
        // The click used to return as soon as it asked, and the step succeeded with the menu closed.
        var menu = new SlowMenu(_clock) { ExpandIgnored = true };
        var e = Assert.Throws<RetryableActionException>(() => Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal("the menu did not open", e.Message);
        Assert.Equal(OpenState.Closed, menu.State);

        var tree = new SlowMenu(_clock) { ExpandIgnored = true };
        e = Assert.Throws<RetryableActionException>(() => Opening.Open(tree, Wait(), Opening.DidNotOpen));
        Assert.Equal("the element did not open", e.Message);
    }

    [Fact]
    public void A_menu_that_opens_late_is_found_open_by_the_next_attempt_and_not_asked_again()
    {
        var menu = new SlowMenu(_clock) { Delay = Opening.OpenLimit + TimeSpan.FromMilliseconds(500) };
        Assert.Throws<RetryableActionException>(() => Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        _clock.Advance(TimeSpan.FromSeconds(1));
        Assert.True(Opening.Open(menu, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal(1, menu.Expands);
    }

    [Fact]
    public void A_leaf_or_a_state_that_cannot_be_read_is_left_to_the_caller()
    {
        var leaf = new SlowMenu(_clock) { Now = OpenState.Leaf };
        Assert.False(Opening.Open(leaf, Wait(), Opening.MenuDidNotOpen));
        var unreadable = new SlowMenu(_clock) { Unreadable = true };
        Assert.False(Opening.Open(unreadable, Wait(), Opening.MenuDidNotOpen));
        Assert.Equal(0, leaf.Expands + unreadable.Expands);
    }

    private static readonly CultureInfo Us = CultureInfo.GetCultureInfo("en-US");
    private static readonly CultureInfo Gb = CultureInfo.GetCultureInfo("en-GB");

    [Theory]
    [InlineData("Ada Lovelace", "Ada Lovelace")]
    [InlineData("", "")]
    [InlineData("03152026", "2026-03-15")]          // a web page's date input: its value is ISO, the parts were typed
    [InlineData("2026-03-15", "3/15/2026 12:00:00 AM")] // a WPF DatePicker shows the date in the machine's culture
    [InlineData("2026-03-15", "3/15/2026")]
    [InlineData("3/15/2026", "2026-03-15")]
    [InlineData("03", "3")]                          // a spinner of a date input
    [InlineData("2026", "2026")]
    [InlineData("1,500.00", "1500")]
    [InlineData("5551234567", "(555) 123-4567")]     // a mask adds its separators
    [InlineData("ab12", "AB12")]                     // a field that shows capitals
    [InlineData("line one\nline two", "line one\r\nline two")]
    [InlineData("C:\\out\\line-items.csv", "C:\\out\\line-items.csv ")]
    public void A_field_that_shows_what_was_typed_in_its_own_form_is_confirmed(string typed, string shown) =>
        Assert.True(FillCheck.Shows(typed, shown, Us));

    [Theory]
    [InlineData("03152026", "")]                     // #121: the date input stayed empty
    [InlineData("03152026", "152026-03-15")]         // #121: the digits went to another part of the field
    [InlineData("03152026", "152026-03-03")]
    [InlineData("2026-03-15", "2026-03-16")]
    [InlineData("hunter2-long", "hunter2-lo")]       // a field that cut the text off
    [InlineData("1.5", "15")]
    [InlineData("Ada", "Ada Lovelace")]
    [InlineData("", "left over")]
    [InlineData("x", null)]
    public void A_field_that_holds_something_else_is_not_confirmed(string typed, string? shown) =>
        Assert.False(FillCheck.Shows(typed, shown, Us));

    [Fact]
    public void A_typed_number_counts_only_with_its_groups_where_the_culture_puts_them()
    {
        // A group separator the parser takes anywhere would read 1,5 as 15: a tenfold error reported as a success.
        var de = CultureInfo.GetCultureInfo("de-DE");
        Assert.False(FillCheck.Shows("1,5", "15", Us));
        Assert.False(FillCheck.Shows("1.5", "15", de));
        Assert.False(FillCheck.Shows("12,34", "1234", Us));
        Assert.True(FillCheck.Shows("1000", "1,000", Us));
        Assert.True(FillCheck.Shows("1,000", "1000", Us));
        Assert.True(FillCheck.Shows("12,345.60", "12345.6", Us));
        Assert.True(FillCheck.Shows("-1,000", "-1000", Us));
        Assert.True(FillCheck.Shows("1.000", "1000", de));
        Assert.True(FillCheck.Shows("1,5", "1,50", de));
        Assert.True(FillCheck.Shows("03", "3", Us));
        Assert.True(FillCheck.WellGrouped("1,23,456", CultureInfo.GetCultureInfo("en-IN").NumberFormat)
            || CultureInfo.GetCultureInfo("en-IN").NumberFormat.NumberGroupSizes is [3]);
    }

    [Fact]
    public void A_typed_date_is_read_in_the_machine_s_culture()
    {
        // 3/12/2026 is 3 December where the day comes first, as the app reads it on such a machine.
        Assert.True(FillCheck.Shows("3/12/2026", "03/12/2026", Gb));
        Assert.True(FillCheck.Shows("3/12/2026", "2026-12-03", Gb));
        Assert.False(FillCheck.Shows("3/12/2026", "2026-12-03", Us));
        Assert.True(FillCheck.Shows("15032026", "2026-03-15", Gb));
        Assert.Equal("MMddyyyy", FillCheck.DigitsForm(Us));
        Assert.Equal("ddMMyyyy", FillCheck.DigitsForm(CultureInfo.GetCultureInfo("de-DE")));
        Assert.Equal("yyyyMMdd", FillCheck.DigitsForm(CultureInfo.GetCultureInfo("ja-JP")));
    }

    [Theory]
    [InlineData("03152026", "", "the field is empty after 8 characters were typed into it")]
    [InlineData("s3cret-value", "s3cret-v", "the field holds only the first 8 characters of the 12 typed")]
    [InlineData("03152026", "152026-03-15", "the field does not show what was typed: it holds 12 characters where 8 were typed")]
    [InlineData("", "old text", "the field still holds 8 characters after it was cleared")]
    [InlineData("abc", null, "the field's value cannot be read back, so what it holds cannot be confirmed")]
    public void A_fill_that_did_not_land_says_what_the_field_holds_without_its_text(string typed, string? shown, string message)
    {
        var said = FillCheck.Mismatch(typed, shown);
        Assert.Equal(message, said);
        if (typed.Length > 0) Assert.DoesNotContain(typed, said);
        if (!string.IsNullOrEmpty(shown)) Assert.DoesNotContain(shown, said);
    }

    [Fact]
    public void A_fill_waits_for_a_field_that_shows_the_value_late()
    {
        var at = _clock.GetUtcNow() + TimeSpan.FromMilliseconds(600);
        string? Read() => _clock.GetUtcNow() >= at ? "2026-03-15" : "";
        Assert.True(FillCheck.WaitShows(Read, "03152026", Wait(), Us));
        Assert.False(FillCheck.WaitShows(() => "", "03152026", Wait(), Us));
    }

    // What the password fields of the sample apps showed through UI Automation on the hosted Windows runner (value, then
    // document text): a web page in WebView2 draws U+2022 per character in both, and an empty one has U+FFFC as its
    // document text; a WPF PasswordBox's value is always empty and its document text has U+25CF per character.
    [Theory]
    [InlineData("••••••••", "••••••••", 8)]
    [InlineData("", "￼", 0)]
    [InlineData("", "●●●", 3)]
    [InlineData("", "", 0)]
    [InlineData("••", null, 2)]
    [InlineData("***", "", 3)]
    public void A_password_field_s_length_is_counted_from_its_masks(string? value, string? text, int length) =>
        Assert.Equal(length, FillCheck.MaskedLength(value, text));

    [Theory]
    [InlineData("", null)]               // An empty value alone tells nothing (WPF's is always empty).
    [InlineData(null, null)]
    [InlineData("Access denied", null)]  // A fixed text in place of the value.
    [InlineData("", "demo1234")]         // A text that is not a mask is not counted.
    [InlineData("", "aaaa")]
    [InlineData("••*", null)]  // Two kinds of mask are not one mask.
    public void A_password_field_that_shows_no_mask_has_no_length(string? value, string? text) =>
        Assert.Null(FillCheck.MaskedLength(value, text));

    private static PasswordCount Cleared(string typed, int? before = 0, int? empty = 0)
    {
        var count = new PasswordCount(typed);
        count.Before(before);
        count.Empty(empty);
        return count;
    }

    [Fact]
    public void A_password_fill_is_confirmed_by_a_count_that_was_0_while_empty_and_followed_the_typing()
    {
        // The masks arrive a moment after the keys, as on a web page.
        var at = _clock.GetUtcNow() + TimeSpan.FromMilliseconds(600);
        int? Late() => _clock.GetUtcNow() >= at ? 8 : 0;
        Assert.Equal(PasswordFill.Confirmed, Cleared("demo1234").Wait(Late, Wait(), last: false));
        // Counted in UTF-16 units or in characters as a person sees them.
        Assert.Equal(PasswordFill.Confirmed, Cleared("a\U0001F600").Wait(() => 2, Wait(), last: false));
        Assert.Equal(PasswordFill.Confirmed, Cleared("a\U0001F600").Wait(() => 3, Wait(), last: false));
        Assert.Equal(PasswordFill.Confirmed, Cleared("").Wait(() => 0, Wait(), last: false));
        // A field that shows no count cannot be confirmed, which is not a failure.
        Assert.Equal(PasswordFill.NotConfirmable, Cleared("demo1234", null, null).Wait(() => null, Wait(), last: false));
        Assert.Equal("the password field did not take the typed text", FillCheck.PasswordNotTaken);
    }

    [Fact]
    public void Keys_a_late_clear_wiped_are_not_taken_and_the_direct_set_is_checked()
    {
        // The defect: the field was empty, the keys went out, a clear landed after them. The count stays 0.
        var count = Cleared("demo1234");
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 0, Wait(), last: false));
        // The text set directly shows: confirmed.
        Assert.Equal(PasswordFill.Confirmed, count.Wait(() => 8, Wait(), last: true));
        // Some keys lost: not yet, then the direct set.
        count = Cleared("demo1234");
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 5, Wait(), last: false));
        Assert.Equal(PasswordFill.Confirmed, count.Wait(() => 8, Wait(), last: true));
        // A field that showed a count of its content (before the clear) and is still empty after the keys and the
        // direct set did not take the text: the step fails.
        count = Cleared("demo1234", before: 4);
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 0, Wait(), last: false));
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 0, Wait(), last: true));
    }

    [Fact]
    public void A_control_that_draws_its_own_number_of_masks_is_never_failed_for_it()
    {
        // The same 8 masks empty and filled: its count is not trusted, at once (no wait).
        var start = _clock.GetUtcNow();
        Assert.Equal(PasswordFill.Untrusted, Cleared("abcde", before: 8, empty: 8).Wait(() => 8, Wait(), last: false));
        Assert.Equal(start, _clock.GetUtcNow());
        // No masks when empty, 8 once it holds anything: after the direct set its count still differs and is not 0,
        // which cannot be told from a control's own number of masks.
        var count = Cleared("abcde");
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 8, Wait(), last: false));
        Assert.Equal(PasswordFill.Untrusted, count.Wait(() => 8, Wait(), last: true));
        // No masks ever: the count never followed the typing.
        count = Cleared("abcde");
        Assert.Equal(PasswordFill.NotTaken, count.Wait(() => 0, Wait(), last: false));
        Assert.Equal(PasswordFill.Untrusted, count.Wait(() => 0, Wait(), last: true));
        // The notes and the failure name no length.
        foreach (var said in new[] { FillCheck.PasswordConfirmedNote, FillCheck.PasswordNotConfirmableNote, FillCheck.PasswordUntrustedNote, FillCheck.PasswordNotTaken })
            Assert.False(said.Any(char.IsDigit), said);
    }

    /// <summary>A field that applies a value set on it <paramref name="lagMs"/> after the call, as a web page does.</summary>
    private sealed class LateField(FakeTimeProvider clock, string? text, int lagMs)
    {
        private DateTimeOffset? _clearAt;
        public int Clears { get; private set; }
        public string? Read() => text is null ? null : _clearAt is { } at && clock.GetUtcNow() >= at ? "" : text;
        public void Clear()
        {
            Clears++;
            _clearAt = clock.GetUtcNow() + TimeSpan.FromMilliseconds(lagMs);
        }
    }

    [Fact]
    public void The_keys_go_out_only_once_the_field_shows_the_clear()
    {
        // The clear lands 400 ms after the call: typing before then would be wiped by it.
        var field = new LateField(_clock, "abcd", 400);
        var start = _clock.GetUtcNow();
        FillCheck.ClearBeforeTyping(field.Read, field.Clear, Wait());
        Assert.Equal(1, field.Clears);
        Assert.Equal("", field.Read());
        Assert.True(_clock.GetUtcNow() - start >= TimeSpan.FromMilliseconds(400));
    }

    [Fact]
    public void An_empty_field_is_not_cleared_and_an_unreadable_one_is_cleared_without_a_wait()
    {
        var empty = new LateField(_clock, "", 400);
        FillCheck.ClearBeforeTyping(empty.Read, empty.Clear, Wait());
        Assert.Equal(0, empty.Clears);
        var unreadable = new LateField(_clock, null, 400);
        var start = _clock.GetUtcNow();
        FillCheck.ClearBeforeTyping(unreadable.Read, unreadable.Clear, Wait());
        Assert.Equal(1, unreadable.Clears);
        Assert.Equal(start, _clock.GetUtcNow());
        // A field that never shows the clear (it keeps a placeholder) costs the show limit, and the typing goes on.
        var stuck = new LateField(_clock, "(___) ___-____", int.MaxValue / 2);
        start = _clock.GetUtcNow();
        FillCheck.ClearBeforeTyping(stuck.Read, stuck.Clear, Wait());
        Assert.Equal(1, stuck.Clears);
        Assert.InRange(_clock.GetUtcNow() - start, FillCheck.ShowLimit, FillCheck.ShowLimit + TimeSpan.FromMilliseconds(200));
    }

    [Theory]
    [InlineData("Edit", true)]
    [InlineData("WindowsForms10.Edit.app.0.1f550a4_r3_ad1", true)]
    [InlineData("RICHEDIT50W", true)]
    [InlineData("PasswordBox", false)]
    [InlineData("", false)]
    [InlineData("Chrome_RenderWidgetHostHWND", false)]
    public void Only_a_Win32_edit_is_asked_for_its_text_length(string className, bool edit) =>
        Assert.Equal(edit, FillCheck.IsWin32Edit(className));

    // A web page's date input as UI Automation shows it on the hosted Windows runner (WebView2): an Edit whose value is
    // 2026-03-15 or empty, with three Spinner parts whose range values run 1..12, 1..31 and 1..275760 (0 when empty),
    // in the order the page's language puts them.
    private static FieldPart Month(double v) => new(v, 1, 12);
    private static FieldPart Day(double v) => new(v, 1, 31);
    private static FieldPart Year(double v) => new(v, 1, 275760);

    [Fact]
    public void A_date_input_s_parts_are_told_apart_by_their_bounds_not_their_order()
    {
        Assert.Equal("2027-04-20", FieldParts.DateOf([Month(4), Day(20), Year(2027)]));
        Assert.Equal("2027-04-20", FieldParts.DateOf([Day(20), Month(4), Year(2027)]));
        Assert.Equal("2027-04-20", FieldParts.DateOf([Year(2027), Month(4), Day(20)]));
        // An empty part (0, out of its bounds) empties the date, as the page's value is then.
        Assert.Equal("", FieldParts.DateOf([Month(4), Day(0), Year(2027)]));
        Assert.Equal("", FieldParts.DateOf([Month(0), Day(0), Year(0)]));
        // Not a date's parts, or no date: unknown.
        Assert.Null(FieldParts.DateOf([new FieldPart(9, 1, 12), new FieldPart(30, 0, 59)]));
        Assert.Null(FieldParts.DateOf([Month(4), Day(20), new FieldPart(1, 1, 2)]));
        Assert.Null(FieldParts.DateOf([Month(4), Day(31), Year(2027)]));
        Assert.Null(FieldParts.DateOf([Month(4), Day(20), new FieldPart(null, null, null)]));
    }

    [Theory]
    [InlineData("2027-04-20", PartsAgreement.Agree)]
    [InlineData("2026-03-15", PartsAgreement.Disagree)] // #247: the value kept the date set before the parts were typed.
    [InlineData("", PartsAgreement.Disagree)]
    [InlineData(null, PartsAgreement.Disagree)]
    public void A_date_input_s_value_is_compared_with_its_parts(string? value, PartsAgreement agreement) =>
        Assert.Equal(agreement, FieldParts.Compare(value, [Month(4), Day(20), Year(2027)]));

    [Fact]
    public void A_field_without_parts_or_with_an_empty_part_reads_as_before()
    {
        Assert.Equal(PartsAgreement.NoParts, FieldParts.Compare("anything", []));
        Assert.Equal(PartsAgreement.Agree, FieldParts.Compare("", [Month(4), Day(0), Year(2027)]));
        Assert.Equal("", FieldParts.ReadAgreed(() => "", () => [Month(4), Day(0), Year(2027)], typed: true, Wait()));
        Assert.Equal("Ada", FieldParts.ReadAgreed(() => "Ada", () => [], typed: false, Wait()));
    }

    [Fact]
    public void A_read_waits_for_a_value_that_lags_its_parts_and_otherwise_fails_without_it()
    {
        var at = _clock.GetUtcNow() + TimeSpan.FromMilliseconds(600);
        string Lagging() => _clock.GetUtcNow() >= at ? "2027-04-20" : "2026-03-15";
        IReadOnlyList<FieldPart> Parts() => [Month(4), Day(20), Year(2027)];
        Assert.Equal("2027-04-20", FieldParts.ReadAgreed(Lagging, Parts, typed: true, Wait()));
        // A value that never catches up: the read fails after the show limit, and the earlier date is not returned.
        var start = _clock.GetUtcNow();
        var e = Assert.Throws<RetryableActionException>(() => FieldParts.ReadAgreed(() => "2026-03-15", Parts, typed: true, Wait()));
        Assert.Equal("the field's value and its parts disagree, so the value was not returned", e.Message);
        Assert.Equal(FillCheck.ShowLimit, _clock.GetUtcNow() - start);
    }

    [Fact]
    public void An_unknown_mapping_fails_only_after_a_part_was_typed()
    {
        // A time input's hour and minute: no known way to make its value from them.
        IReadOnlyList<FieldPart> Time() => [new FieldPart(9, 1, 12), new FieldPart(30, 0, 59)];
        Assert.Equal(PartsAgreement.Unknown, FieldParts.Compare("09:30", Time()));
        Assert.Equal("09:30", FieldParts.ReadAgreed(() => "09:30", Time, typed: false, Wait()));
        var e = Assert.Throws<RetryableActionException>(() => FieldParts.ReadAgreed(() => "09:30", Time, typed: true, Wait()));
        Assert.Equal(FieldParts.Disagree, e.Message);
    }

    private static ControlReading R(string type, string name = "", bool hasToggle = false, ToggleValue? toggle = null,
        IReadOnlyList<string>? selection = null, double? range = null, bool hasValue = false, string? value = null) =>
        new(type, name, hasToggle, toggle, selection, range, hasValue, value);

    [Fact]
    public void Read_of_a_check_box_says_whether_it_is_checked_not_its_label()
    {
        // #122: read returned "VIP customer".
        Assert.Equal("on", ReadOut.Of(R("CheckBox", "VIP customer", true, ToggleValue.On, hasValue: true, value: "")));
        Assert.Equal("off", ReadOut.Of(R("CheckBox", "VIP customer", true, ToggleValue.Off)));
        Assert.Equal("indeterminate", ReadOut.Of(R("CheckBox", "VIP customer", true, ToggleValue.Indeterminate)));
        Assert.Equal("on", ReadOut.Of(R("RadioButton", "Express", true, ToggleValue.On)));
        Assert.Equal("off", ReadOut.Of(R("Button", "Bold", true, ToggleValue.Off)));
        var e = Assert.Throws<RetryableActionException>(() => ReadOut.Of(R("CheckBox", "VIP customer", true, null)));
        Assert.Equal("the check box does not report whether it is checked", e.Message);
        Assert.Throws<RetryableActionException>(() => ReadOut.Of(R("CheckBox", "VIP customer")));
    }

    [Fact]
    public void Read_of_a_combo_box_returns_the_selected_item()
    {
        // #122: a WPF combo box read as an empty text (its value), not the selected item.
        Assert.Equal("Paused", ReadOut.Of(R("ComboBox", "Status", selection: ["Paused"], hasValue: true, value: "")));
        // A web page's select: no Selection pattern, its value is the selected option.
        Assert.Equal("Closed", ReadOut.Of(R("ComboBox", "Status", hasValue: true, value: "Closed")));
        Assert.Equal("North, South", ReadOut.Of(R("List", "Regions", selection: ["North", "South"])));
        Assert.Equal("", ReadOut.Of(R("ComboBox", "Status", selection: [], hasValue: true, value: "")));
        Assert.Equal("", ReadOut.Of(R("List", "Regions", selection: [])));
    }

    [Fact]
    public void Read_of_an_empty_text_box_is_empty_not_its_label()
    {
        // #122: an empty field read as its label ("Renewal date").
        Assert.Equal("", ReadOut.Of(R("Edit", "Renewal date", hasValue: true, value: "")));
        Assert.Equal("2026-03-15", ReadOut.Of(R("Edit", "Renewal date", hasValue: true, value: "2026-03-15")));
        var e = Assert.Throws<RetryableActionException>(() => ReadOut.Of(R("Edit", "Renewal date", hasValue: true, value: null)));
        Assert.Equal("the text box's value cannot be read", e.Message);
    }

    [Fact]
    public void Read_of_a_slider_or_spinner_returns_its_number()
    {
        Assert.Equal("3", ReadOut.Of(R("Spinner", "Month Renewal date", range: 3, hasValue: true, value: "03")));
        Assert.Equal("0.5", ReadOut.Of(R("Slider", "Volume", range: 0.5)));
    }

    [Fact]
    public void Read_of_a_label_a_cell_or_a_link_is_unchanged()
    {
        Assert.Equal("12 line items", ReadOut.Of(R("Text", "12 line items")));
        Assert.Equal("1000-0001", ReadOut.Of(R("DataItem", "Document Row 0", hasValue: true, value: "1000-0001")));
        Assert.Equal("Granite Tools", ReadOut.Of(R("DataItem", "Granite Tools", hasValue: true, value: "")));
        Assert.Equal("Save", ReadOut.Of(R("Button", "Save")));
        var e = Assert.Throws<RetryableActionException>(() => ReadOut.Of(R("Text")));
        Assert.Equal("the label shows no text, value or state to read", e.Message);
    }

    [Fact]
    public void A_wait_reads_at_least_once_and_never_past_the_step_s_time()
    {
        var reads = 0;
        var wait = Wait(budgetMs: 300);
        var start = _clock.GetUtcNow();
        Assert.False(wait.Until(() => { reads++; return false; }, TimeSpan.FromSeconds(5)));
        Assert.Equal(TimeSpan.FromMilliseconds(300), _clock.GetUtcNow() - start);
        Assert.False(wait.HasTime);
        reads = 0;
        Assert.False(wait.Until(() => { reads++; return false; }, TimeSpan.FromSeconds(5)));
        Assert.Equal(1, reads);
    }
}
