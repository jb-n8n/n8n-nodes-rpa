using System.Runtime.InteropServices;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Conditions;
using FlaUI.Core.Definitions;
using FlaUI.Core.Exceptions;
using FlaUI.Core.Patterns;
using FlaUI.UIA3;
using Rpa.Runner.Core.Ui;
using GridRow = Rpa.Runner.Core.Ui.GridRow;

namespace Rpa.Runner.Windows;

/// <summary>
/// A grid, table or list in details view over UI Automation (<see cref="IUiGrid"/>): an element with the Grid pattern
/// (WPF's DataGrid, a WinForms DataGridView, a Win32 list view, a web table). Its rows are its children (one level down
/// in a web table's row group); a row's index is its own GridItem row, else its first cell's; its cells are the children
/// with GridItem, in order, each read as its Value, else its Name. The headers are the Table pattern's column headers,
/// else a header row among the children. A list that virtualizes its rows is scrolled through the Scroll pattern of the
/// element or of the nearest ancestor that scrolls it (a web table sits in a scrolling block). Patterns only: no input,
/// no selection, no focus. Each cell's element and each header's element go with the texts, so that GridReader leaves
/// out the cells whose value must not leave the runner (Redaction.HidesValue).
/// </summary>
internal sealed class UiaGrid : IUiGrid
{
    /// <summary>How many levels above the grid the element that scrolls it may be.</summary>
    private const int ScrollerLevels = 4;

    /// <summary>UIA_ScrollPatternNoScroll: leave that direction as it is.</summary>
    private const double NoScroll = -1;

    /// <summary>How long a scroll may take to show.</summary>
    private static readonly TimeSpan ScrollWait = TimeSpan.FromMilliseconds(800);

    private readonly UIA3Automation _automation;
    private readonly AutomationElement _grid;
    private readonly ConditionBase _controls;
    private readonly AutomationElement? _scroller;

    /// <summary>The GridItem rows of header cells that sit inside the grid (a web table's header row).</summary>
    private readonly HashSet<int> _headerRows = [];

    private double? _saved;

    private UiaGrid(UIA3Automation automation, AutomationElement grid)
    {
        _automation = automation;
        _grid = grid;
        _controls = new PropertyCondition(automation.PropertyLibrary.Element.IsControlElement, true);
        var headers = ReadHeaders();
        Headers = headers.Select(TextOf).ToList();
        HeaderElements = headers.Select(h => (IUiNode?)new UiaNode(automation, h)).ToList();
        _scroller = FindScroller();
    }

    /// <summary>The element as a grid, or null when it has no Grid pattern.</summary>
    public static UiaGrid? Open(UIA3Automation automation, UiaNode node) => UiaNode.Guard<UiaGrid?>(() =>
        node.Element.Patterns.Grid.IsSupported ? new UiaGrid(automation, node.Element) : null);

    public IReadOnlyList<string> Headers { get; }

    public IReadOnlyList<IUiNode?> HeaderElements { get; }

    public int? RowCount => UiaNode.Guard<int?>(() =>
    {
        int n;
        try { n = _grid.Patterns.Grid.Pattern.RowCount.Value; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException) { return null; }
        return n < 0 ? null : Math.Max(0, n - _headerRows.Count);
    });

    public IReadOnlyList<GridRow> RowsInView() => UiaNode.Guard<IReadOnlyList<GridRow>>(() =>
    {
        var rows = new List<GridRow>();
        foreach (var child in Children(_grid))
        {
            var type = TypeOf(child);
            var children = Children(child);
            if (IsHeaderRow(child, type, children)) continue;
            var cells = children.Where(HasGridItem).ToList();
            // A row group (a web table's body) holds the rows: one level down.
            if (type is ControlType.Group or ControlType.Pane && cells.Count == 0 && GridRowOf(child) is null)
            {
                foreach (var row in children)
                {
                    var inner = Children(row);
                    if (!IsHeaderRow(row, TypeOf(row), inner)) Add(rows, row, inner.Where(HasGridItem).ToList());
                }
                continue;
            }
            Add(rows, child, cells);
        }
        return rows;
    });

    public void ScrollToTop() => UiaNode.Guard(() =>
    {
        if (_scroller is null) return;
        var p = _scroller.Patterns.Scroll.Pattern;
        var before = p.VerticalScrollPercent.Value;
        _saved ??= before;
        if (before <= 0) return;
        p.SetScrollPercent(NoScroll, 0);
        Moved(p, before);
    });

    public bool ScrollDown() => UiaNode.Guard(() =>
    {
        if (_scroller is null) return false;
        var p = _scroller.Patterns.Scroll.Pattern;
        var before = p.VerticalScrollPercent.Value;
        if (before < 0 || before >= 100) return false;
        _saved ??= before;
        p.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement);
        return Moved(p, before);
    });

    /// <summary>
    /// The row on screen through its own ScrollItem pattern (a virtualized row's element stays its item's, so it scrolls
    /// to it), then read again as <see cref="RowsInView"/> reads it. Null, so that GridReader scrolls from the top
    /// instead, when the row's element has no ScrollItem, went away, stays off screen or now holds another row.
    /// </summary>
    public GridRow? BringIntoView(GridRow row) => UiaNode.Guard<GridRow?>(() =>
    {
        if (row.Element is not UiaNode node) return null;
        var el = node.Element;
        try
        {
            if (el.Properties.IsOffscreen.ValueOrDefault)
            {
                if (!el.Patterns.ScrollItem.IsSupported) return null;
                if (_scroller is not null) _saved ??= _scroller.Patterns.Scroll.Pattern.VerticalScrollPercent.Value;
                el.Patterns.ScrollItem.Pattern.ScrollIntoView();
                var until = DateTime.UtcNow + ScrollWait;
                while (el.Properties.IsOffscreen.ValueOrDefault)
                {
                    if (DateTime.UtcNow >= until) return null;
                    Thread.Sleep(25);
                }
            }
            var rows = new List<GridRow>();
            Add(rows, el, Children(el).Where(HasGridItem).ToList());
            return rows is [var now] && now.Index == row.Index ? now : null;
        }
        catch (Exception e) when (e is ElementNotAvailableException or COMException or PropertyNotSupportedException or PatternNotSupportedException)
        {
            return null;
        }
    });

    public void Restore()
    {
        if (_scroller is null || _saved is not double saved) return;
        _saved = null;
        try
        {
            _scroller.Patterns.Scroll.Pattern.SetScrollPercent(NoScroll, saved);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            // The list went away or does not take the position back: nothing more to do.
        }
    }

    /// <summary>Adds a row: one with an index or cells, or one of the types that hold rows (then without an index it is
    /// a row the grid does not number). Anything else among the children (a scroll bar, a label) is not a row.</summary>
    private void Add(List<GridRow> rows, AutomationElement row, List<AutomationElement> cells)
    {
        var own = GridRowOf(row);
        var index = own ?? (cells.Count > 0 ? GridRowOf(cells[0]) : null);
        if (index is null && cells.Count == 0 && !HoldsRows(TypeOf(row))) return;
        if (index is int i)
        {
            if (_headerRows.Contains(i)) return;
            index = i - _headerRows.Count(h => h < i);
        }
        var node = new UiaNode(_automation, row);
        // A row without cells is one text, its own: the row is then that cell's element.
        List<IUiNode?> elements = cells.Count > 0 ? cells.Select(c => (IUiNode?)new UiaNode(_automation, c)).ToList() : [node];
        List<string> texts = cells.Count > 0 ? cells.Select(TextOf).ToList() : [TextOf(row)];
        rows.Add(new GridRow(index, texts, node, elements));
    }

    private static bool HoldsRows(ControlType type) =>
        type is not (ControlType.Header or ControlType.HeaderItem or ControlType.ScrollBar or ControlType.Thumb or ControlType.Button
            or ControlType.Separator or ControlType.ToolTip or ControlType.Image or ControlType.Text or ControlType.Edit
            or ControlType.Hyperlink or ControlType.CheckBox or ControlType.ToolBar or ControlType.StatusBar or ControlType.TitleBar
            or ControlType.MenuBar or ControlType.Menu or ControlType.Window or ControlType.Group or ControlType.Pane);

    /// <summary>The header elements: the Table pattern's column headers, else the header cells of a header row among the
    /// children; none when the control shows none.</summary>
    private List<AutomationElement> ReadHeaders()
    {
        if (_grid.Patterns.Table.IsSupported)
        {
            AutomationElement[] items;
            try { items = _grid.Patterns.Table.Pattern.ColumnHeaders.ValueOrDefault ?? []; }
            catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException) { items = []; }
            if (items.Length > 0)
            {
                foreach (var h in items)
                    if (GridRowOf(h) is int r) _headerRows.Add(r);
                return items.ToList();
            }
        }
        // A header row among the children: WPF's column headers presenter, a DataGridView's top row.
        foreach (var child in Children(_grid))
        {
            var children = Children(child);
            if (IsHeaderRow(child, TypeOf(child), children)) return children.Where(c => IsHeaderCell(TypeOf(c))).ToList();
        }
        return [];
    }

    /// <summary>A Header element, or an element without GridItem whose children are all headers.</summary>
    private static bool IsHeaderRow(AutomationElement el, ControlType type, List<AutomationElement> children)
    {
        if (type == ControlType.Header) return true;
        if (IsHeaderCell(type) || HasGridItem(el)) return false;
        return children.Count > 0 && children.All(c => IsHeaderCell(TypeOf(c)));
    }

    private static bool IsHeaderCell(ControlType type) => type is ControlType.Header or ControlType.HeaderItem;

    private AutomationElement? FindScroller()
    {
        var walker = _automation.TreeWalkerFactory.GetControlViewWalker();
        AutomationElement? cur = _grid;
        for (var level = 0; level <= ScrollerLevels && cur is not null; level++)
        {
            if (ScrollsVertically(cur)) return cur;
            if (TypeOf(cur) == ControlType.Window) return null;
            cur = walker.GetParent(cur);
        }
        return null;
    }

    private static bool ScrollsVertically(AutomationElement el)
    {
        try { return el.Patterns.Scroll.IsSupported && el.Patterns.Scroll.Pattern.VerticallyScrollable.Value; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException) { return false; }
    }

    /// <summary>Waits until the vertical position left <paramref name="before"/>, then a moment for the rows to follow;
    /// false when it did not move.</summary>
    private static bool Moved(IScrollPattern p, double before)
    {
        var until = DateTime.UtcNow + ScrollWait;
        while (true)
        {
            if (Math.Abs(p.VerticalScrollPercent.Value - before) > 1e-6)
            {
                Thread.Sleep(50);
                return true;
            }
            if (DateTime.UtcNow >= until) return false;
            Thread.Sleep(25);
        }
    }

    private List<AutomationElement> Children(AutomationElement el) => el.FindAll(TreeScope.Children, _controls).ToList();

    private static ControlType TypeOf(AutomationElement el) => el.Properties.ControlType.ValueOrDefault;

    private static bool HasGridItem(AutomationElement el) => el.Patterns.GridItem.IsSupported;

    private static int? GridRowOf(AutomationElement el)
    {
        try { return el.Patterns.GridItem.IsSupported ? el.Patterns.GridItem.Pattern.Row.Value : null; }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException) { return null; }
    }

    /// <summary>A cell's text: its Value (a DataGridView cell's Name is "Column Row 3"), else its Name.</summary>
    private static string TextOf(AutomationElement el)
    {
        try
        {
            if (el.Patterns.Value.IsSupported) return el.Patterns.Value.Pattern.Value.ValueOrDefault ?? "";
        }
        catch (Exception e) when (e is COMException or PropertyNotSupportedException or PatternNotSupportedException or UnauthorizedAccessException) { }
        return el.Properties.Name.ValueOrDefault ?? "";
    }
}
