using System.Windows;

namespace WebView2Demo;

/// <summary>
/// WebView2 Demo: a window that shows <c>Page.html</c> in a WebView2 control. Sign in (user <c>clerk</c>, password
/// <c>demo1234</c>), search 300 customers, pick one, edit the form and Save: the page posts the form to the host, which
/// writes <c>customer.json</c> into the folder named in "Save to".
/// <code>WebView2Demo.exe [--pin-column]</code>
/// --pin-column loads the page marked data-pin-column="on" on its html element (it is loaded from a string, so it has no
/// query): the table gets a PIN column (made-up values), a credential-like
/// column that a table read leaves out and a row target may not look in. Without it the table is as it always was.
/// Exit code 3 when the WebView2 Runtime (Evergreen) is not installed, 2 on another argument.
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length > 0 && args is not ["--pin-column"])
        {
            MessageBox.Show("Usage: WebView2Demo.exe [--pin-column]", "WebView2 Demo", MessageBoxButton.OK, MessageBoxImage.Information);
            return 2;
        }
        return new Application().Run(new HostWindow(pinColumn: args.Length > 0));
    }
}
