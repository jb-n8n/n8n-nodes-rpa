using System.Windows;

namespace WpfDemo;

/// <summary>
/// WPF Demo: sign in (user <c>clerk</c>, password <c>demo1234</c>), search 500 customers by name or company, pick one
/// in the grid, edit the detail form and Save it as <c>customer.json</c> into the folder named in "Save to".
/// <code>WpfDemo.exe</code>
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main()
    {
        var app = new Application();
        return app.Run(new LoginWindow());
    }
}
