using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Core.Tests;

/// <summary>GridReader: a whole grid by row index, over a fake grid that virtualizes its rows as WPF's DataGrid does.</summary>
public sealed class GridReaderTests
{
    private static readonly Action InTime = () => { };

    private static GridTable Read(FakeGrid g, int maxRows = 5000) => GridReader.Read(g, maxRows, InTime);

    [Fact]
    public void Reads_every_row_of_a_virtualized_grid_in_order_by_scrolling_and_puts_the_scroll_position_back()
    {
        var g = new FakeGrid(500) { Top = 40 };
        var t = Read(g);
        Assert.Equal(["Column 0", "Column 1", "Column 2"], t.Columns);
        Assert.Equal(500, t.Rows.Count);
        Assert.Equal(["r0c0", "r0c1", "r0c2"], t.Rows[0]);
        Assert.Equal(["r499c0", "r499c1", "r499c2"], t.Rows[^1]);
        Assert.Equal(Enumerable.Range(0, 500).Select(i => $"r{i}c1"), t.Rows.Select(r => r[1]));
        Assert.True(g.ScrolledDown >= 44);
        Assert.Equal(40, g.Top);
        Assert.Equal(1, g.Restores);
    }

    [Fact]
    public void A_grid_that_holds_every_row_is_read_without_scrolling()
    {
        var g = new FakeGrid(300) { Scrolls = false };
        Assert.Equal(300, Read(g).Rows.Count);
        Assert.Equal(0, g.ScrolledDown);
        // The pages of a scrolling grid stop as soon as every row it states was read.
        var all = new FakeGrid(10) { View = 13 };
        Assert.Equal(10, Read(all).Rows.Count);
        Assert.Equal(0, all.ScrolledDown);
        // An empty grid is an empty table.
        Assert.Empty(Read(new FakeGrid(0)).Rows);
    }

    [Fact]
    public void At_the_maximum_the_read_fails_with_the_count_the_grid_states_and_the_two_ways_out()
    {
        var g = new FakeGrid(500) { Top = 7 };
        var e = Assert.Throws<RpcException>(() => Read(g, 100));
        Assert.Equal(RpcErrors.LimitCode, e.Code);
        Assert.Equal("limit", e.Name);
        Assert.Equal("limit: the list has more than 100 rows (it says 500). Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first", e.Message);
        // Stopped before the first scroll: the count says it all.
        Assert.Equal(0, g.ScrolledDown);
        Assert.Equal(7, g.Top);
        Assert.Equal(1, g.Restores);
    }

    [Fact]
    public void A_grid_that_states_no_count_fails_at_the_row_after_the_maximum_and_maxRows_10000_names_only_the_filter()
    {
        var g = new FakeGrid(150) { StatesCount = false, Top = 20 };
        var e = Assert.Throws<RpcException>(() => Read(g, 100));
        Assert.Equal("limit: the list has more than 100 rows. Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first", e.Message);
        Assert.Equal(20, g.Top);
        var big = new FakeGrid(0) { StatedCount = 10001 };
        var most = Assert.Throws<RpcException>(() => Read(big, GridReader.MaxRows));
        Assert.Equal("limit: the list has more than 10000 rows (it says 10001). Narrow the list with the app's own search or filter first", most.Message);
        // Exactly maxRows rows are read.
        Assert.Equal(100, Read(new FakeGrid(100) { StatesCount = false }, 100).Rows.Count);
    }

    [Fact]
    public void A_column_headed_like_a_credential_comes_back_empty_with_its_header_and_is_listed_in_HiddenColumns()
    {
        var g = new FakeGrid(30) { Headers = ["Name", "Password", "City"] };
        var t = Read(g);
        Assert.Equal(["Name", "Password", "City"], t.Columns);
        Assert.Equal(30, t.Rows.Count);
        Assert.All(t.Rows, r => Assert.Equal("", r[1]));
        Assert.Equal(["r29c0", "", "r29c2"], t.Rows[^1]);
        Assert.Equal([1], t.HiddenColumns);
        // A header element that hides its value hides its column too (a header named like a credential id).
        var byElement = new FakeGrid(3) { HeaderElements = [null, null, new FakeNode("HeaderItem", "Code", "colApiKey")] };
        var u = Read(byElement);
        Assert.All(u.Rows, r => Assert.Equal("", r[2]));
        Assert.Equal([2], u.HiddenColumns);
    }

    [Fact]
    public void A_password_cell_or_a_cell_with_a_credential_like_id_comes_back_empty_and_its_column_is_listed()
    {
        var g = new FakeGrid(40);
        g.CellNodes[(17, 1)] = new FakeNode("Edit", "r17c1") { IsPassword = true };
        g.CellNodes[(33, 2)] = new FakeNode("DataItem", "r33c2", "txtToken");
        var t = Read(g);
        Assert.Equal(["r17c0", "", "r17c2"], t.Rows[17]);
        Assert.Equal(["r33c0", "r33c1", ""], t.Rows[33]);
        Assert.Equal("r16c1", t.Rows[16][1]);
        Assert.Equal([1, 2], t.HiddenColumns);
        // Scan yields the row already empty there, with the cells it left out.
        var again = new FakeGrid(40);
        again.CellNodes[(17, 1)] = new FakeNode("Edit", "r17c1") { IsPassword = true };
        var row = GridReader.Scan(again, 100, InTime).Single(r => r.Index == 17);
        again.Restore();
        Assert.Equal("", row.Cells[1]);
        Assert.Equal([1], row.HiddenCells);
    }

    [Fact]
    public void A_plain_grid_hides_nothing()
    {
        var g = new FakeGrid(20) { HeaderElements = [new FakeNode("HeaderItem", "Column 0"), new FakeNode("HeaderItem", "Column 1"), new FakeNode("HeaderItem", "Column 2")] };
        g.CellNodes[(4, 0)] = new FakeNode("DataItem", "r4c0", "cell4");
        var t = Read(g);
        Assert.Empty(t.HiddenColumns);
        Assert.Equal(["r4c0", "r4c1", "r4c2"], t.Rows[4]);
    }

    [Fact]
    public void A_count_lower_than_the_rows_the_grid_shows_is_not_trusted_to_stop_the_read()
    {
        var low = new FakeGrid(40) { StatedCount = 5 };
        var t = Read(low);
        Assert.Equal(40, t.Rows.Count);
        Assert.Equal(["r39c0", "r39c1", "r39c2"], t.Rows[^1]);
        // At the maximum the sentence does not repeat a count the grid was seen to get wrong.
        var e = Assert.Throws<RpcException>(() => Read(new FakeGrid(40) { StatedCount = 5 }, 20));
        Assert.Equal("limit: the list has more than 20 rows. Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first", e.Message);
    }

    [Fact]
    public void More_than_200_columns_or_8_MiB_of_cell_text_fail_with_their_limit()
    {
        var wide = new FakeGrid(3, columns: 201);
        Assert.Equal("limit: the list has 201 columns, more than 200. Show fewer columns in the app first", Assert.Throws<RpcException>(() => Read(wide)).Message);
        // Cells wider than the headers count too.
        var cells = new FakeGrid(3, columns: 2);
        cells.Rows[1] = Enumerable.Range(0, 205).Select(c => "x").ToArray();
        Assert.Equal("limit: the list has 205 columns, more than 200. Show fewer columns in the app first", Assert.Throws<RpcException>(() => Read(cells)).Message);
        var text = new FakeGrid(40, columns: 1);
        for (var r = 0; r < 40; r++) text.Rows[r] = [new string('a', 256 * 1024)];
        var e = Assert.Throws<RpcException>(() => Read(text));
        Assert.Equal(RpcErrors.LimitCode, e.Code);
        Assert.Equal("limit: the list's cells hold more than 8 MiB of text by row 33. Narrow the list with the app's own search or filter first", e.Message);
        Assert.Equal(1, text.Restores);
    }

    [Fact]
    public void A_grid_that_does_not_number_its_rows_is_refused_and_never_matched_by_text()
    {
        var g = new FakeGrid(20) { Unnumbered = true };
        var e = Assert.Throws<RpcException>(() => Read(g));
        Assert.Equal(RpcErrors.InvalidParams, e.Code);
        Assert.StartsWith("invalid params: the element does not number its rows", e.Message);
        Assert.Contains("aria-rowindex", e.Message);
        Assert.Equal(1, g.Restores);
    }

    [Fact]
    public void A_row_that_changes_between_pages_a_gap_or_a_new_row_count_means_the_list_changed()
    {
        // A row in the overlap of two pages shows other text the second time.
        var changed = new FakeGrid(100) { OnScroll = g => g.Rows[12] = ["moved", "x", "y"] };
        Assert.Equal("the list changed while it was read", Assert.Throws<RetryableActionException>(() => Read(changed)).Message);
        Assert.Equal(1, changed.Restores);
        // A scroll that skips rows (more than a view).
        var gap = new FakeGrid(100) { Step = 20 };
        Assert.Equal("the list changed while it was read", Assert.Throws<RetryableActionException>(() => Read(gap)).Message);
        // A row added while it was read, after the overlap: the count it states changed.
        var added = new FakeGrid(30) { OnScroll = g => { if (g.Rows.Count == 30) g.Rows.Insert(0, ["new", "x", "y"]); } };
        Assert.Throws<RetryableActionException>(() => Read(added));
        // A list that does not start at its first row after scrolling to the top.
        var notTop = new FakeGrid(30) { Scrolls = false };
        notTop.Rows.RemoveAt(0);
        var shifted = new ShiftedGrid(notTop, 1);
        Assert.Equal("the list did not show its first row", Assert.Throws<RetryableActionException>(() => GridReader.Read(shifted, 100, InTime)).Message);
    }

    [Fact]
    public void A_read_that_runs_out_of_time_stops_between_pages()
    {
        var g = new FakeGrid(500);
        var pages = 0;
        var e = Assert.Throws<RetryableActionException>(() => GridReader.Read(g, 1000, () =>
        {
            if (++pages > 3) throw new RetryableActionException("out of time");
        }));
        Assert.Equal("out of time", e.Message);
        Assert.Equal(3, g.ScrolledDown);
        Assert.Equal(1, g.Restores);
    }

    [Fact]
    public void Scan_yields_each_row_once_with_its_index()
    {
        var g = new FakeGrid(60);
        var seen = GridReader.Scan(g, 100, InTime).Select(r => r.Index).ToList();
        g.Restore();
        Assert.Equal(Enumerable.Range(0, 60).Select(i => (int?)i), seen);
    }

    /// <summary>A grid whose row indexes start at <c>by</c>, as one that did not scroll to its first row.</summary>
    private sealed class ShiftedGrid(FakeGrid inner, int by) : IUiGrid
    {
        public IReadOnlyList<string> Headers => inner.Headers;
        public IReadOnlyList<IUiNode?> HeaderElements => inner.HeaderElements;
        public int? RowCount => inner.RowCount;
        public IReadOnlyList<GridRow> RowsInView() => inner.RowsInView().Select(r => r with { Index = r.Index + by }).ToList();
        public void ScrollToTop() => inner.ScrollToTop();
        public bool ScrollDown() => inner.ScrollDown();
        public void Restore() => inner.Restore();
    }
}
