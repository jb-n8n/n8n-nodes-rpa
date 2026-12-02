using System.Windows;

namespace WebView2Demo;

/// <summary>
/// WebView2 Demo: a window that shows <c>Page.html</c> in a WebView2 control. Sign in (user <c>clerk</c>, password
/// <c>demo1234</c>), search 300 customers, pick one, edit the form and Save: the page posts the form to the host, which
/// writes <c>customer.json</c> into the folder named in "Save to".
/// <code>WebView2Demo.exe</code>
/// Exit code 3 when the WebView2 Runtime (Evergreen) is not installed.
/// </summary>
internal static class Program
{
    [STAThread]
    private static int Main() => new Application().Run(new HostWindow());
}
