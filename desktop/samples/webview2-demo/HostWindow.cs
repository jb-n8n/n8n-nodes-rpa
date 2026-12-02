using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace WebView2Demo;

public sealed class HostWindow : Window
{
    private readonly WebView2 _web = new();

    public HostWindow()
    {
        Title = "WebView2 Demo";
        Width = 960;
        Height = 760;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Content = _web;
        Loaded += async (_, _) => await StartAsync();
    }

    private async Task StartAsync()
    {
        try
        {
            var data = Path.Combine(Path.GetTempPath(), "rpa-webview2-demo-" + Environment.UserName);
            var env = await CoreWebView2Environment.CreateAsync(null, data);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (Exception e) when (e is WebView2RuntimeNotFoundException or InvalidOperationException or System.Runtime.InteropServices.COMException)
        {
            Environment.Exit(3);
            return;
        }
        // A local page only: no navigation away from it, no pop-ups, no dev tools or context menu.
        _web.CoreWebView2.Settings.AreDevToolsEnabled = false;
        _web.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
        _web.CoreWebView2.NewWindowRequested += (_, e) => e.Handled = true;
        _web.CoreWebView2.WebMessageReceived += (_, e) => Save(e.TryGetWebMessageAsString());
        using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Page.html")!;
        using var r = new StreamReader(s);
        _web.NavigateToString(r.ReadToEnd());
    }

    /// <summary>The page's Save: {"dir": "...", "customer": {...}}. The file name is fixed.</summary>
    private void Save(string message)
    {
        using var doc = JsonDocument.Parse(message);
        var dir = doc.RootElement.GetProperty("dir").GetString() ?? "";
        if (dir.Length == 0 || !Path.IsPathFullyQualified(dir)) return;
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "customer.json"), doc.RootElement.GetProperty("customer").GetRawText());
        _web.CoreWebView2.PostWebMessageAsString("saved");
    }
}
