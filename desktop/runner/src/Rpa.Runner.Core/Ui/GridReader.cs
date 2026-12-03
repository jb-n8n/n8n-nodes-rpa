using System.Globalization;
using System.Text;
using Rpa.Runner.Core.Protocol;

namespace Rpa.Runner.Core.Ui;

/// <summary>
/// One row of a grid or list as the control holds it now: its index in the whole list (UI Automation's GridItem row,
/// header rows not counted; null when the control does not number it), one text per cell in column order, and the row's
/// element.
/// </summary>
public sealed record GridRow(int? Index, IReadOnlyList<string> Cells, IUiNode? Element);

/// <summary>
/// A grid, table or list in details view, read through UI Automation patterns only: no input goes to the app, no row is
/// selected or focused. Rows a control virtualizes are reached by scrolling it (its Scroll pattern).
/// </summary>
public interface IUiGrid
{
    /// <summary>The column headers as the control shows them ("" for one without text); none when it shows none.</summary>
    IReadOnlyList<string> Headers { get; }

    /// <summary>The number of rows the control states it has (header rows not counted), read now; null when it states none.</summary>
    int? RowCount { get; }

    /// <summary>The rows the control holds in its tree now, top to bottom, header rows left out.</summary>
    IReadOnlyList<GridRow> RowsInView();

    /// <summary>Scrolls to the first row; nothing when the control does not scroll.</summary>
    void ScrollToTop();

    /// <summary>Scrolls down by about one view; false at the end, or when the control does not scroll.</summary>
    bool ScrollDown();

    /// <summary>Puts the scroll position back where it was before the first scroll.</summary>
    void Restore();
}

/// <summary>Every row of a grid, and its headers.</summary>
public sealed record GridTable(IReadOnlyList<string> Columns, IReadOnlyList<IReadOnlyList<string>> Rows);

/// <summary>
/// Reads a whole grid by row index, never by row text: from the first row down, each row the one after the last row
/// read. A row seen again (pages overlap) must show the same text; a different text, a gap or a changed row count means
/// the list changed while it was read, and the read starts again from the top (<see cref="RetryableActionException"/>).
/// The table is returned whole or not at all: more rows than the step's maxRows, more columns than
/// <see cref="MaxColumns"/> or more cell text than <see cref="MaxTextBytes"/> stop the read with a <c>limit:</c>
/// sentence (<see cref="RpcErrors.Limit"/>). The scroll position is put back however the read ends.
/// </summary>
public static class GridReader
{
    /// <summary>The most rows one read may ask for (maxRows).</summary>
    public const int MaxRows = 10000;

    public const int MaxColumns = 200;

    /// <summary>The most cell text one read returns, in UTF-8 bytes (8 MiB).</summary>
    public const int MaxTextBytes = 8 * 1024 * 1024;

    // The limit sentences, after "limit: " (the engine's tests read them from here). {0}: maxRows, {1}: RowsItSays or "".
    public const string TooManyRows = "the list has more than {0} rows{1}. Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first";
    public const string TooManyRowsAtMost = "the list has more than {0} rows{1}. Narrow the list with the app's own search or filter first";
    public const string RowsItSays = " (it says {0})";
    public const string TooManyColumns = "the list has {0} columns, more than 200. Show fewer columns in the app first";
    public const string TooMuchText = "the list's cells hold more than 8 MiB of text by row {0}. Narrow the list with the app's own search or filter first";

    public const string NoRows = "the element does not hold rows: a table read needs a grid, a table or a list in details view";
    public const string Unnumbered =
        "the element does not number its rows (UI Automation's GridItem), so they cannot be told apart by their place in the list; a web grid that shows only part of its rows needs aria-rowindex";

    private const string Changed = "the list changed while it was read";

    /// <summary>
    /// Reads every row. <paramref name="checkTime"/> runs before each page and throws when the read is out of time.
    /// Throws <see cref="RpcException"/> (limit, invalid params) and <see cref="RetryableActionException"/> (the list
    /// changed: read again).
    /// </summary>
    public static GridTable Read(IUiGrid grid, int maxRows, Action checkTime)
    {
        try
        {
            var headers = grid.Headers;
            var rows = new List<IReadOnlyList<string>>();
            foreach (var row in Scan(grid, maxRows, checkTime)) rows.Add(row.Cells);
            return new GridTable(headers, rows);
        }
        finally
        {
            grid.Restore();
        }
    }

    /// <summary>
    /// Each row of the grid once, in order, as it is read (with its element, while it is in view), after the checks
    /// <see cref="Read"/> describes. Scrolls the grid; the caller puts it back (<see cref="IUiGrid.Restore"/>).
    /// </summary>
    public static IEnumerable<GridRow> Scan(IUiGrid grid, int maxRows, Action checkTime)
    {
        if (grid.Headers.Count > MaxColumns) throw RpcErrors.Limit(string.Format(CultureInfo.InvariantCulture, TooManyColumns, grid.Headers.Count));
        var stated = grid.RowCount;
        if (stated > maxRows) throw TooMany(maxRows, stated);
        // A count the control states is trusted to stop the scroll early until more rows than it states were read.
        var trusted = stated;
        grid.ScrollToTop();
        // The text of every row read, by index, to check a row seen again.
        var read = new List<IReadOnlyList<string>>();
        long bytes = 0;
        for (var page = 0; ; page++)
        {
            checkTime();
            // Every page shows at least one row not seen yet, or the scroll ends: more pages than rows is a list that
            // keeps moving.
            if (page > maxRows + 1) throw new RetryableActionException(Changed);
            foreach (var row in grid.RowsInView())
            {
                if (row.Index is not int i) throw RpcErrors.InvalidParamsError(Unnumbered);
                if (i < 0) throw new RetryableActionException(Changed);
                if (i < read.Count)
                {
                    if (!read[i].SequenceEqual(row.Cells, StringComparer.Ordinal)) throw new RetryableActionException(Changed);
                    continue;
                }
                // The first row after scrolling to the top is row 0; after that, each row the next one.
                if (i > read.Count) throw new RetryableActionException(read.Count == 0 ? "the list did not show its first row" : Changed);
                if (row.Cells.Count > MaxColumns) throw RpcErrors.Limit(string.Format(CultureInfo.InvariantCulture, TooManyColumns, row.Cells.Count));
                if (read.Count >= maxRows) throw TooMany(maxRows, trusted);
                foreach (var cell in row.Cells) bytes += Encoding.UTF8.GetByteCount(cell);
                if (bytes > MaxTextBytes) throw RpcErrors.Limit(string.Format(CultureInfo.InvariantCulture, TooMuchText, read.Count + 1));
                read.Add(row.Cells);
                if (trusted is int t && read.Count > t) trusted = null;
                yield return row;
            }
            // Every row the control says it has: no need to scroll for more.
            if (trusted is int n && read.Count >= n) break;
            if (!grid.ScrollDown()) break;
        }
        if (grid.RowCount != stated) throw new RetryableActionException(Changed);
        if (trusted is int all && read.Count < all) throw new RetryableActionException($"the list showed {read.Count} of the {all} rows it says it has");
    }

    private static RpcException TooMany(int maxRows, int? stated)
    {
        var says = stated is int n ? string.Format(CultureInfo.InvariantCulture, RowsItSays, n) : "";
        return RpcErrors.Limit(string.Format(CultureInfo.InvariantCulture, maxRows >= MaxRows ? TooManyRowsAtMost : TooManyRows, maxRows, says));
    }
}
