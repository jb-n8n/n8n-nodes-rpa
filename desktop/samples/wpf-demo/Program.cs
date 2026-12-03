using System.Windows;

namespace WpfDemo;

/// <summary>
/// WPF Demo: sign in (user <c>clerk</c>, password <c>demo1234</c>), search 500 customers by name or company, pick one
/// in the grid, edit the detail form and Save it as <c>customer.json</c> into the folder named in "Save to".
/// <code>WpfDemo.exe [--pin-column]</code>
/// --pin-column adds a PIN column to the grid (made-up values), a credential-like column that a table read leaves out
/// and a row target may not look in. Without it the grid is as it always was.
/// </summary>
internal static class Program
{
    /// <summary>Whether the grid shows the PIN column (--pin-column).</summary>
    public static bool PinColumn { get; private set; }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--pin-column"]) PinColumn = true;
        else if (args.Length > 0)
        {
            MessageBox.Show("Usage: WpfDemo.exe [--pin-column]", "WPF Demo", MessageBoxButton.OK, MessageBoxImage.Information);
            return 2;
        }
        var app = new Application();
        return app.Run(new LoginWindow());
    }
}
