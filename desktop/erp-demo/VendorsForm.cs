using System.Globalization;

namespace ErpDemo;

/// <summary>One vendor. All values are fixed by formula, so tests can assert exact rows.</summary>
internal sealed record Vendor(string Id, string Name, string City, string Status);

/// <summary>The vendor master: 300 vendors, the same on every machine.</summary>
internal static class Vendors
{
    public const int Count = 300;
    public static readonly string[] Columns = ["Vendor", "Name", "City", "Status"];

    private static readonly string[] Words = ["Acme", "Blue River", "Granite", "Harbor", "Summit", "Northwind", "Cedar"];
    private static readonly string[] Kinds = ["Paper", "Logistics", "Tools", "Foods", "Energy", "Metals"];
    private static readonly string[] Cities = ["Berlin", "Lyon", "Leeds", "Austin", "Osaka", "Porto", "Gdansk"];
    private static readonly string[] Statuses = ["Active", "On hold", "Closed"];

    public static IReadOnlyList<Vendor> All() => Enumerable.Range(1, Count).Select(i => new Vendor(
        Id: "V-" + i.ToString("0000", CultureInfo.InvariantCulture),
        Name: $"{Words[i % Words.Length]} {Kinds[i % Kinds.Length]} {i.ToString("000", CultureInfo.InvariantCulture)}",
        City: Cities[i % Cities.Length],
        Status: Statuses[i % Statuses.Length])).ToList();
}

/// <summary>
/// The vendor list (ErpDemo.exe --vendors): a Win32 list view (WinForms ListView, details view) of the 300 vendors,
/// taller than the window, as legacy apps show master data. Nothing in it writes. With --pin-column it shows a PIN
/// column after Status (made-up values).
/// </summary>
internal sealed class VendorsForm : Form
{
    public VendorsForm(bool pinColumn = false)
    {
        Name = "VendorsForm";
        Text = "ERP Demo - Vendors";
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(620, 360);
        Font = new Font("Segoe UI", 9f);
        var list = new ListView
        {
            Name = "lstVendors",
            AccessibleName = "Vendors",
            View = View.Details,
            FullRowSelect = true,
            MultiSelect = false,
            HideSelection = false,
            Dock = DockStyle.Fill,
        };
        foreach (var (column, width) in Vendors.Columns.Zip(new[] { 80, 240, 120, 100 }))
            list.Columns.Add(new ColumnHeader { Name = "col" + column, Text = column, Width = width });
        if (pinColumn) list.Columns.Add(new ColumnHeader { Name = "colPin", Text = "PIN", Width = 60 });
        list.BeginUpdate();
        var n = 0;
        foreach (var v in Vendors.All())
        {
            n++;
            var cells = pinColumn
                ? new[] { v.Id, v.Name, v.City, v.Status, (n * 7919 % 10000).ToString("0000", CultureInfo.InvariantCulture) }
                : new[] { v.Id, v.Name, v.City, v.Status };
            list.Items.Add(new ListViewItem(cells) { Name = v.Id });
        }
        list.EndUpdate();
        Controls.Add(list);
    }
}
