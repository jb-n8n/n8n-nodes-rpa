using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Time.Testing;
using Rpa.Runner.Core.Policy;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Runs;

namespace Rpa.Runner.Core.Tests;

/// <summary>A runner service over the fake desktop, driven through the JSON-RPC dispatcher like a real client.</summary>
public sealed class Harness : IDisposable
{
    public const string RunId = "run-1";

    /// <param name="policyExtra">Fields added to the default policy, each with a leading comma (<c>, "clipboardRead": true</c>).</param>
    /// <param name="helpers">The default policy also allows <see cref="HelperPattern"/> as a helper process.</param>
    /// <param name="fileLog">Log to <see cref="LogDir"/> (so a test can read what the runner logged).</param>
    public Harness(string? policyJson = null, bool realTime = true, string policyExtra = "", bool helpers = false, bool fileLog = false)
    {
        Root = Directory.CreateTempSubdirectory("rpa-runner-test-").FullName;
        AppPath = Path.Combine(Root, "apps", "ErpDemo.exe");
        HelperPattern = Path.Combine(Root, "EdgeWebView", "Application", "*", "msedgewebview2.exe");
        LogDir = Path.Combine(Root, "logs");
        Log = fileLog ? new RunnerLog(LogDir, console: false) : RunnerLog.Silent;
        Directory.CreateDirectory(Path.GetDirectoryName(AppPath)!);
        File.WriteAllText(AppPath, "fake");
        var helperPolicy = helpers
            ? $$""", "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{JsonSerializer.Serialize(HelperPattern)}} }]"""
            : "";
        Policy = RunnerPolicy.Parse(policyJson ?? $$"""
            {
              "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{JsonSerializer.Serialize(AppPath)}}, "allowedArgs": [["--ui", "v2"]] }],
              "writeControls": [{ "exe": "ErpDemo.exe", "automationId": "btnPost" }],
              "gatedKeys": ["Ctrl+S", "F11"],
              "maxFileBytes": 1024{{helperPolicy}}{{policyExtra}}
            }
            """);
        Time = realTime ? null : new FakeTimeProvider(DateTimeOffset.Parse("2026-10-29T10:00:00Z"));
        TimeProvider time = Time is null ? TimeProvider.System : Time;
        Runs = new RunManager(Path.Combine(Root, "exports"), Processes, time, Log, Paths, Desktop.ClearClipboard);
        Service = new RunnerService(Desktop, Processes, Policy, Runs, time, Log, "0.1.0-test", Paths);
        Dispatcher = new RpcDispatcher(Service, Log);
    }

    public string Root { get; }
    public string AppPath { get; }

    /// <summary>A WebView2-style helper path pattern under the root: <c>EdgeWebView/Application/*/msedgewebview2.exe</c>.</summary>
    public string HelperPattern { get; }

    /// <summary>Where the log goes with <c>fileLog</c>.</summary>
    public string LogDir { get; }

    /// <summary>A path <see cref="HelperPattern"/> matches: a version folder in place of the star.</summary>
    public string HelperPath(string version = "156.0.4314.56") => HelperPattern.Replace("*", version, StringComparison.Ordinal);

    /// <summary>Everything logged so far (with <c>fileLog</c>).</summary>
    public string LogText() =>
        Directory.Exists(LogDir) ? string.Concat(Directory.GetFiles(LogDir).Select(File.ReadAllText)) : "";
    public RunnerPolicy Policy { get; }
    public FakeTimeProvider? Time { get; }
    public FakeDesktop Desktop { get; } = new();
    public FakeProcessHost Processes { get; } = new();
    public FakePathSecurity Paths { get; } = new();
    public RunnerLog Log { get; }
    public RunManager Runs { get; }
    public RunnerService Service { get; }
    public RpcDispatcher Dispatcher { get; }
    public string? ExportDir { get; private set; }
    private int _id;

    /// <summary>Sends a request; returns the whole response object.</summary>
    public JsonObject Send(string method, object? @params = null)
    {
        var req = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = ++_id, ["method"] = method };
        if (@params is not null) req["params"] = JsonSerializer.SerializeToNode(@params);
        var text = Dispatcher.HandleAsync(req.ToJsonString(), CancellationToken.None).GetAwaiter().GetResult();
        var resp = JsonNode.Parse(text!)!.AsObject();
        Assert.Equal(_id, resp["id"]!.GetValue<int>());
        return resp;
    }

    public JsonNode Ok(string method, object? @params = null)
    {
        var r = Send(method, @params);
        Assert.True(r["error"] is null, $"{method} failed: {r["error"]?.ToJsonString()}");
        return r["result"]!;
    }

    public JsonObject Err(string method, object? @params, int code)
    {
        var r = Send(method, @params);
        Assert.True(r["error"] is not null, $"{method} unexpectedly succeeded: {r["result"]?.ToJsonString()}");
        var e = r["error"]!.AsObject();
        Assert.Equal(code, e["code"]!.GetValue<int>());
        return e;
    }

    public void Begin(long leaseMs = 30000)
    {
        ExportDir = Ok("run.begin", new { runId = RunId, leaseMs })["exportDir"]!.GetValue<string>();
    }

    /// <summary>Begins a run, launches the app and shows its main window (in front, focused).</summary>
    public FakeNode BeginWithApp()
    {
        Begin();
        var pid = Ok("app.launch", new { runId = RunId, app = new { exe = "ErpDemo.exe" } })["pid"]!.GetValue<int>();
        var w = MainWindow(pid);
        Desktop.Windows.Insert(0, w);
        Desktop.Foreground = w;
        return w;
    }

    public static FakeNode MainWindow(int pid)
    {
        var w = new FakeNode("Window", "ERP Demo - Line items", "MainForm", pid);
        w.Child("Edit", "User name", "txtUser", n => n.Value = "clerk")
         .Child("Edit", "Password", "txtPassword", n => { n.IsPassword = true; n.Value = "should-never-leave"; })
         .Child("Button", "Sign in", "btnSignIn")
         .Child("Button", "Post", "btnPost")
         .Child("Edit", "API key", "txtApiKey", n => n.Value = "also-hidden");
        var list = new FakeNode("List", "Results", "lstResults");
        list.Child("ListItem", "Row A", "").Child("ListItem", "Row B", "");
        w.Add(list);
        var pane = new FakeNode("Pane");
        pane.Child("Button", "Inner", "btnInner");
        w.Add(pane);
        var post = (FakeNode)w.GetChildren().Single(c => c.AutomationId == "btnPost");
        post.Child("Text", "Post", "lblPostCaption");
        return w;
    }

    public static object T(params object[] path) => new { path };

    public void Dispose()
    {
        Runs.Dispose();
        try { Directory.Delete(Root, true); }
        catch (IOException) { }
    }
}
