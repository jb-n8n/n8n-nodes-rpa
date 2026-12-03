namespace ErpDemo;

/// <summary>
/// ERP Demo: a deliberately plain "legacy ERP" for desktop automation tests. Sign in (user <c>clerk</c>, password
/// <c>demo1234</c>), search line items by company code and date range, read the results, export them as CSV.
///
/// <code>ErpDemo.exe [--ui v1|v2] [--vendors] [--pin-column]</code>
/// v2 is the same app after an "upgrade": the Search button is now "Find" (automation id btnFind), Export moved from
/// File to a new Reports menu ("Export line items..."), and a confirmation dialog appears before the Save dialog.
/// --vendors opens the vendor list instead (a Win32 list view of 300 vendors, VendorsForm), without a sign-in.
/// --pin-column adds a PIN column (made-up values) to the line items grid, or to the vendor list: a credential-like
/// column that a table read leaves out and a row target may not look in. Without it both are as they always were.
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
#if ERP_DEMO_V2
        var ui = UiVersion.V2;
#else
        var ui = UiVersion.V1;
#endif
        var vendors = false;
        var pinColumn = false;
        for (var i = 0; i < args.Length; i++)
        {
            if (args[i] is "--vendors" or "/vendors") vendors = true;
            else if (args[i] is "--pin-column") pinColumn = true;
            else if (args[i] is "--ui" or "/ui" && i + 1 < args.Length)
            {
                switch (args[++i].ToLowerInvariant())
                {
                    case "v1": ui = UiVersion.V1; break;
                    case "v2": ui = UiVersion.V2; break;
                    default: return Usage();
                }
            }
            else return Usage();
        }
        ApplicationConfiguration.Initialize();
        Application.Run(vendors ? new VendorsForm(pinColumn) : new LoginForm(ui, pinColumn));
        return 0;
    }

    private static int Usage()
    {
        MessageBox.Show("Usage: ErpDemo.exe [--ui v1|v2] [--vendors] [--pin-column]", "ERP Demo", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 2;
    }
}

internal enum UiVersion { V1, V2 }
