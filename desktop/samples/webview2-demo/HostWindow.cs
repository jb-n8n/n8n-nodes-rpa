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
    private readonly bool _pinColumn;

    /// <param name="pinColumn">Mark the page so that its table shows the PIN column (--pin-column).</param>
    public HostWindow(bool pinColumn = false)
    {
        _pinColumn = pinColumn;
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
        // NavigateToString loads the page as about:blank (a data: URL in some versions); any other navigation is cancelled.
        _web.CoreWebView2.NavigationStarting += (_, e) =>
        {
            if (!e.Uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase) && e.Uri != "about:blank") e.Cancel = true;
        };
        _web.CoreWebView2.WebMessageReceived += (_, e) =>
        {
            // Only the app's own page (loaded from a string: about:blank or a data: URL) may ask for a save.
            if (e.Source != "about:blank" && !e.Source.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return;
            Save(e.TryGetWebMessageAsString());
        };
        using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Page.html")!;
        using var r = new StreamReader(s);
        var page = r.ReadToEnd();
        if (_pinColumn) page = page.Replace("<html lang=\"en\">", "<html lang=\"en\" data-pin-column=\"on\">", StringComparison.Ordinal);
        _web.NavigateToString(page);
    }

    /// <summary>The page's Save: {"dir": "...", "customer": {...}}. The file name is fixed.
    /// Sample only: a real host must not take a file path from the page. It would pick the folder itself (a save dialog, or a
    /// folder of its own), because a page, or anything that gets into it, would otherwise write where it likes.</summary>
    private void Save(string? message)
    {
        if (message is null) return;
        try
        {
            using var doc = JsonDocument.Parse(message);
            if (!doc.RootElement.TryGetProperty("dir", out var d) || d.GetString() is not { Length: > 0 } dir || !Path.IsPathFullyQualified(dir)) return;
            if (!doc.RootElement.TryGetProperty("customer", out var customer)) return;
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "customer.json"), customer.GetRawText());
            _web.CoreWebView2.PostWebMessageAsString("saved");
        }
        catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { }
    }
}
