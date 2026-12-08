using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Rpa.Runner.Scenario;

// Drives the ERP Demo through a running RPA desktop runner, as n8n would, and checks every result.
//   Rpa.Runner.Scenario --url wss://127.0.0.1:8765/rpa/v1 --fingerprint AB:CD:... --app C:\...\v1\ErpDemo.exe
//                       --app-v2 C:\...\v2\ErpDemo.exe --out <dir>
// With --write-gate protected|unprotected (and no --app-v2) it runs only the write gate's check: the v1 app's Post,
// without and with write: true, under a policy that protects btnPost or one that lists no write control.
// With --sample wpf|webview2 (and --app the sample's exe) it drives that sample app instead (SampleScenario.cs).
// With --vendors on it also reads the v1 app's vendor list, a Win32 list view (ErpDemo.exe --vendors, which the
// policy's allowedArgs must list). With --rows on it also drives row targets on the line items grid and the vendor list,
// each launched with --pin-column (RowScenario.cs; allowedArgs must list --pin-column and --vendors --pin-column). A
// sample (--sample) always runs its row targets after its scenario, launched with --pin-column.
// With --app-unprotected <path> (an allowed app without a sha256 pin, in a folder standard users can change) it also
// checks that app.launch refuses that app and names its folder.
// The token comes from RPA_RUNNER_TOKEN. Exit code 0 when every check passed.
// Through RPA Control instead of to the runner: --control https://<RPA Control's host:port> --pool <pool> in place of
// --url and --fingerprint, and the client key (bare, rpa_ck_…) in RPA_CONTROL_CLIENT_KEY. RPA Control's certificate is
// checked against this machine's trust store.
// --describe-input: reads one line from standard input as rpa enroll's program read it before (Console.In) and prints
// its length and the code points of what is not A-Z a-z 0-9 - _, never the line (the CI step pipes a made-up value).
if (args is ["--describe-input"])
{
    var line = Console.In.ReadLine();
    var odd = line is null ? "" : string.Join(", ", line.Select((c, i) => (c, i))
        .Where(p => !(char.IsAsciiLetterOrDigit(p.c) || p.c is '-' or '_')).Select(p => $"U+{(int)p.c:X4} at {p.i}"));
    Console.WriteLine($".NET Console.In.ReadLine(): {(line is null ? "no line" : $"{line.Length} characters, outside A-Za-z0-9-_: {(odd.Length == 0 ? "none" : odd)}")}; InputEncoding {Console.InputEncoding.WebName}");
    return 0;
}
var opts = new Dictionary<string, string>();
for (var i = 0; i + 1 < args.Length; i += 2) opts[args[i]] = args[i + 1];
string Opt(string k) => opts.TryGetValue(k, out var v) ? v : throw new ArgumentException($"missing {k}");
var endpoint = opts.TryGetValue("--control", out var control)
    ? Endpoint.ThroughControl(new Uri(control), Environment.GetEnvironmentVariable("RPA_CONTROL_CLIENT_KEY") ?? throw new ArgumentException("RPA_CONTROL_CLIENT_KEY is not set"), Opt("--pool"))
    : Endpoint.ToRunner(new Uri(Opt("--url")), Environment.GetEnvironmentVariable("RPA_RUNNER_TOKEN") ?? throw new ArgumentException("RPA_RUNNER_TOKEN is not set"), Opt("--fingerprint"));
// --handover <app> (through RPA Control, on a pool of one machine): three runs back to back on that machine, each leaving
// the app with unsaved text (HandoverScenario.cs).
if (opts.TryGetValue("--handover", out var handoverApp)) return await HandoverScenario.RunAsync(endpoint.Connect, handoverApp, Opt("--out"));
bool? writeGate = opts.TryGetValue("--write-gate", out var gate)
    ? gate switch { "protected" => true, "unprotected" => false, _ => throw new ArgumentException("--write-gate is protected or unprotected") }
    : null;
var sample = opts.TryGetValue("--sample", out var smp) ? smp : null;
// --vendors on: also read the v1 app's vendor list (ErpDemo.exe --vendors), which the policy must allow (allowedArgs).
var vendors = opts.TryGetValue("--vendors", out var vnd) && vnd == "on";
// --rows on: also drive row targets on the v1 app's grids (ErpDemo.exe --pin-column, --vendors --pin-column).
var rows = opts.TryGetValue("--rows", out var rws) && rws == "on";
var scenario = new Scenario(endpoint, Opt("--app"), writeGate is null && sample is null ? Opt("--app-v2") : "", Opt("--out"), writeGate, sample, vendors, rows)
{
    UnprotectedApp = opts.TryGetValue("--app-unprotected", out var unprotected) ? unprotected : null,
};
return await scenario.RunAsync();

/// <summary>Where the scenario connects: to the runner (its token, its certificate pinned), or through RPA Control's
/// worker leg (a client key). Refused: the HTTP status of an upgrade with a wrong credential, or with none.</summary>
internal sealed record Endpoint(Func<Task<RpcClient>> Connect, Func<bool, Task<HttpStatusCode>> Refused)
{
    public static Endpoint ToRunner(Uri url, string token, string fingerprint) => new(
        () => RpcClient.ConnectAsync(url, token, fingerprint),
        wrong => RpcClient.RefusedStatusAsync(url, wrong ? "wrong-" + Guid.NewGuid().ToString("N") : null, fingerprint));

    // A wrong client key has the form of one (rpa_ck_ and 32 bytes in base64url), so RPA Control looks it up.
    public static Endpoint ThroughControl(Uri control, string clientKey, string pool) => new(
        () => RpcClient.ConnectThroughControlAsync(control, clientKey, pool),
        wrong => RpcClient.RefusedThroughControlAsync(control,
            wrong ? "rpa_ck_" + Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32)).TrimEnd('=').Replace('+', '-').Replace('/', '_') : null, pool));
}

internal sealed partial class Scenario(Endpoint endpoint, string appPath, string appV2Path, string outDir, bool? writeGate = null, string? sample = null, bool vendors = false, bool rows = false)
{
    /// <summary>An allowed app without a pin in a folder standard users can change (--app-unprotected), or null.</summary>
    public string? UnprotectedApp { get; init; }

    private const string LoginTitle = "ERP Demo - Sign in";
    private const string MainTitle = "ERP Demo - Line items";
    private const string SaveTitle = "Export line items";
    private const string Password = "demo1234";

    private static readonly string[] ExpectedCsv =
    [
        "Document,Date,Company,Vendor,Amount,Currency,Status",
        "1000-0001,2026-01-05,1000,Granite Tools,189.19,EUR,Cleared",
        "1000-0002,2026-01-28,1000,Harbor Foods,268.38,EUR,Blocked",
        "1000-0003,2026-02-20,1000,Summit Energy,347.57,EUR,Open",
        "1000-0004,2026-03-15,1000,Acme Paper Co,426.76,EUR,Cleared",
        "1000-0005,2026-04-07,1000,Blue River Logistics,505.95,EUR,Blocked",
        "1000-0006,2026-04-30,1000,Granite Tools,585.14,EUR,Open",
        "1000-0007,2026-05-23,1000,Harbor Foods,664.33,EUR,Cleared",
        "1000-0008,2026-06-15,1000,Summit Energy,743.52,EUR,Blocked",
        "1000-0009,2026-07-08,1000,Acme Paper Co,822.71,EUR,Open",
        "1000-0010,2026-07-31,1000,Blue River Logistics,901.90,EUR,Cleared",
        "1000-0011,2026-08-23,1000,Granite Tools,981.09,EUR,Blocked",
        "1000-0012,2026-09-15,1000,Harbor Foods,1060.28,EUR,Open",
    ];

    private readonly List<(string Name, bool Ok, string? Detail)> _results = [];
    private RpcClient _rpc = null!;
    private string _runId = "";

    public async Task<int> RunAsync()
    {
        Directory.CreateDirectory(outDir);
        _rpc = await endpoint.Connect();
        try
        {
            if (sample is not null)
            {
                await SampleFlow(sample);
                await SampleRowsFlow(sample);
            }
            else if (writeGate is { } postProtected) await WriteGate(postProtected);
            else
            {
                await MainFlow();
                if (vendors) await VendorsFlow();
                if (rows) await ErpRowsFlow();
                await V2Smoke();
                await V2MenuClicks();
                await V2Repair();
                await LeaseExpiry();
                await WrongToken();
            }
        }
        finally
        {
            await _rpc.DisposeAsync();
        }
        Console.WriteLine();
        Console.WriteLine($"{_results.Count(r => r.Ok)} passed, {_results.Count(r => !r.Ok)} failed");
        return _results.All(r => r.Ok) ? 0 : 1;
    }

    private async Task MainFlow()
    {
        _runId = "scenario-" + Guid.NewGuid().ToString("N")[..8];
        string exportDir = "";
        var pid = 0;
        var ok = await Step("hello reports protocol 1 and an interactive, unlocked session", async () =>
        {
            var r = await Call("hello");
            Expect(r["protocol"]!.GetValue<int>() == 1, "protocol is 1");
            Console.WriteLine($"    runner {r["runner"]!["version"]} on {r["runner"]!["os"]}");
            Expect(r["runner"]!["session"]!["interactive"]!.GetValue<bool>(), "session.interactive");
            Expect(!r["runner"]!["session"]!["locked"]!.GetValue<bool>(), "session not locked");
        });
        ok &= await Step("run.begin returns a fresh, empty export dir", async () =>
        {
            exportDir = (await BeginRun(_runId, 120000))["exportDir"]!.GetValue<string>();
            Expect(Path.IsPathFullyQualified(exportDir) && Directory.Exists(exportDir), "the export dir exists");
            Expect(Directory.GetFileSystemEntries(exportDir).Length == 0, "the export dir is empty");
        });
        if (!ok) return;
        try
        {
            await Step("a second run.begin is runner_busy (-32001)", () =>
                ExpectError(-32001, () => Call("run.begin", new { runId = "other", leaseMs = 10000 })));
            await Step("app.launch of an app outside the policy is policy_refused (-32003)", () =>
                ExpectError(-32003, () => Call("app.launch", new { runId = _runId, app = new { exe = @"C:\Windows\System32\notepad.exe" } })));
            if (UnprotectedApp is { } unprotectedApp)
                await Step("app.launch of an allowed app without a pin, in a folder standard users can change, is policy_refused (-32003) and names the folder", async () =>
                {
                    var e = await ExpectError(-32003, () => Call("app.launch", new { runId = _runId, app = new { exe = unprotectedApp } }));
                    var folder = Path.GetDirectoryName(unprotectedApp)!;
                    Expect(e.RunnerMessage.Contains("is refused because", StringComparison.Ordinal) && e.RunnerMessage.Contains(folder, StringComparison.OrdinalIgnoreCase)
                           && e.RunnerMessage.Contains("install it where only administrators can change files", StringComparison.Ordinal),
                        $"the refusal names the app's folder and what to do (got: {e.RunnerMessage})");
                    Observe(e.RunnerMessage);
                });

            ok = await Step("app.launch starts ErpDemo.exe", async () =>
            {
                pid = (await Call("app.launch", new { runId = _runId, app = new { exe = appPath } }))["pid"]!.GetValue<int>();
                Expect(pid > 0, "pid");
            });
            ok &= await Step("the sign-in window appears and UI Automation sees its controls", async () =>
            {
                await Call("resolve", new { runId = _runId, target = TW(LoginTitle, new { automationId = "txtUser" }), timeoutMs = 30000 });
                await SaveSnapshot("snapshot-login.json", new { title = LoginTitle });
            });
            if (!ok) return;

            ok = await Step("sign in: type user and password, click Sign in", async () =>
            {
                await Act(TW(LoginTitle, new { automationId = "txtUser" }), "type", new { value = "clerk" });
                await Act(TW(LoginTitle, new { automationId = "txtPassword" }), "type", new { value = Password });
                var snap = await SaveSnapshot("snapshot-login-filled.json", new { title = LoginTitle });
                var pwd = snap["nodes"]!.AsArray().First(n => n!["automationId"]!.GetValue<string>() == "txtPassword")!;
                Expect(pwd["valueHidden"]?.GetValue<bool>() == true && pwd["value"] is null, "the password field's value is hidden");
                Expect(!snap.ToJsonString().Contains(Password, StringComparison.Ordinal), "the password never appears in a snapshot");
                await ExpectError(-32003, () => Act(TW(LoginTitle, new { automationId = "txtPassword" }), "read"));
                await Act(TW(LoginTitle, new { automationId = "btnSignIn" }), "click");
                await Call("resolve", new { runId = _runId, target = TW(MainTitle, new { automationId = "cmbCompany" }), timeoutMs = 15000 });
            });
            if (!ok) return;
            await SaveSnapshot("snapshot-main.json", new { title = MainTitle });

            await Step("a write control without write: true is policy_refused (-32003)", () =>
                ExpectError(-32003, () => Act(TW(MainTitle, new { automationId = "btnPost" }), "click")));
            await Step("a gated key without write: true is policy_refused (-32003)", () =>
                ExpectError(-32003, () => Act(TW(MainTitle, new { automationId = "txtDateFrom" }), "key", new { value = "Ctrl+S" })));
            await Step("repair mode refuses type (-32003)", () =>
                ExpectError(-32003, () => Act(TW(MainTitle, new { automationId = "txtDateFrom" }), "type", new { value = "x", mode = "repair" })));
            await Step("not_found (-32004) names the target and the window title", async () =>
            {
                var e = await ExpectError(-32004, () => Call("resolve", new { runId = _runId, target = TW(MainTitle, new { automationId = "btnDoesNotExist" }), timeoutMs = 500 }));
                Expect(e.RunnerMessage.Contains("btnDoesNotExist", StringComparison.Ordinal), "message names the target");
                Expect(e.RunnerMessage.Contains(MainTitle, StringComparison.Ordinal), "message names the window title");
            });
            await Step("not_unique (-32005) gives the count", async () =>
            {
                var e = await ExpectError(-32005, () => Call("resolve", new { runId = _runId, target = TW(MainTitle, new { controlType = "Edit" }), timeoutMs = 0 }));
                Expect(System.Text.RegularExpressions.Regex.IsMatch(e.RunnerMessage, @"found \d+ text boxes"), "message gives N");
            });

            ok = await Step("search company 1000: select, click Search, 12 results", async () =>
            {
                await Act(TW(MainTitle, new { automationId = "cmbCompany" }), "select", new { value = "1000" });
                await Act(TW(MainTitle, new { automationId = "btnSearch" }), "click");
                var count = await Read(TW(MainTitle, new { automationId = "lblResultCount" }));
                Expect(count == "12 line items", $"result count is \"12 line items\" (got \"{count}\")");
            });
            if (!ok) return;
            await SaveSnapshot("snapshot-results.json", new { title = MainTitle }, maxNodes: 1500);

            await Step("read the first row", async () =>
            {
                var detail = await Read(TW(MainTitle, new { automationId = "txtDetail" }));
                Expect(detail == "1000-0001 2026-01-05 Granite Tools 189.19 EUR Cleared", $"detail of row 1 (got \"{detail}\")");
                var cell = await Read(new
                {
                    window = new { title = MainTitle },
                    path = new object[] { new { automationId = "gridResults" }, new { name = "Document Row 0" } },
                    fallbacks = new object[]
                    {
                        new { window = new { title = MainTitle }, path = new object[] { new { automationId = "gridResults" }, new { name = "Row 0" }, new { name = "Document Row 0" } } },
                        new { window = new { title = MainTitle }, path = new object[] { new { automationId = "gridResults" }, new { name = "Row 0" }, new { index = 0, controlType = "DataItem" } } },
                    },
                });
                Expect(cell == "1000-0001", $"the first grid cell is 1000-0001 (got \"{cell}\")");
            });

            await Step("table.read reads the line items grid (a DataGridView) whole: its headers, each row's values by row index; maxRows 5 is the limit (-32009)", async () =>
            {
                var grid = TW(MainTitle, new { automationId = "gridResults" });
                var t = await Call("table.read", new { runId = _runId, target = grid, maxRows = 100, timeoutMs = 30000 });
                var columns = string.Join(",", t["columns"]!.AsArray().Select(c => c!.GetValue<string>()));
                Expect(columns == ExpectedCsv[0], $"the headers are the CSV's (got {columns})");
                var rows = t["rows"]!.AsArray().Select(r => string.Join(",", r!.AsArray().Select(c => c!.GetValue<string>()))).ToList();
                Expect(rows.SequenceEqual(ExpectedCsv.Skip(1)), $"the rows are the CSV's (got {rows.Count}: {string.Join(" | ", rows.Take(2))})");
                var e = await ExpectError(-32009, () => Call("table.read", new { runId = _runId, target = grid, maxRows = 5, timeoutMs = 30000 }));
                const string limit = "limit: the list has more than 5 rows (it says 12). Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first";
                Expect(e.RunnerMessage == limit, $"the limit sentence (got \"{e.RunnerMessage}\")");
            });

            await Step("clipboard.read returns the run's app's fresh copy, refuses another application's, never logs the text", async () =>
            {
                // The policy sets clipboardRead. The app's Copy button puts the detail on the clipboard: the app's
                // process owns it and the clipboard changed since the act began.
                const string detail1 = "1000-0001 2026-01-05 Granite Tools 189.19 EUR Cleared";
                await Act(TW(MainTitle, new { automationId = "btnCopyDetail" }), "click");
                var text = await ReadClipboardAfterCopy();
                Expect(text == detail1, $"the copied detail comes back as it is (got {text.Length} characters)");
                // Another application (Windows PowerShell's Set-Clipboard, which opens no window) copies a secret while
                // the run's window keeps the foreground: it owns the clipboard (or nobody does once it exited). A client
                // in another session than the runner's (RPA_SCENARIO_OTHER_SESSION=1, as behind the RPA Supervisor)
                // cannot copy into the runner's session, so that check is left out there.
                if (Environment.GetEnvironmentVariable("RPA_SCENARIO_OTHER_SESSION") == "1")
                    Observe("another application's copy: not checked, the client runs in another session than the runner");
                else
                {
                    SetClipboard("hunter2 988 374");
                    var e = await ExpectError(-32003, () => Call("clipboard.read", new { runId = _runId }));
                    Observe($"another application's copy: {e.RunnerMessage}");
                    Expect(e.RunnerMessage.Contains("owns it", StringComparison.Ordinal) || e.RunnerMessage.Contains("no window owns the clipboard", StringComparison.Ordinal),
                        "refused because a process outside the run (or no window) owns the clipboard");
                    Expect(!e.RunnerMessage.Contains("hunter2", StringComparison.Ordinal), "the refusal carries no clipboard text");
                }
                // An act that copies nothing: the clipboard has not changed since the run's last act.
                await Read(TW(MainTitle, new { automationId = "txtDetail" }));
                await ExpectError(-32003, () => Call("clipboard.read", new { runId = _runId }));
                var logs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "logs");
                var logged = Directory.Exists(logs) ? string.Concat(Directory.GetFiles(logs).Select(f => { using var r = new StreamReader(new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)); return r.ReadToEnd(); })) : "";
                Expect(logged.Contains("clipboard.read", StringComparison.Ordinal), "the runner logged the clipboard.read calls");
                Expect(!logged.Contains("Granite Tools 189.19", StringComparison.Ordinal) && !logged.Contains("hunter2", StringComparison.Ordinal),
                    "the runner's log never holds the clipboard text");
            });

            ok = await Step("export via File > Export... to {exportDir} with segments", async () =>
            {
                // WinForms menu items expose no automation id, so menus are found by name.
                await Act(TW(MainTitle, new { controlType = "MenuItem", name = "File" }), "click");
                await Act(T(new { controlType = "MenuItem", name = "Export..." }), "click", timeoutMs: 5000);
                await Call("resolve", new { runId = _runId, target = TW(SaveTitle, new { automationId = "1001", controlType = "Edit" }), timeoutMs = 15000 });
                await SaveSnapshot("snapshot-save-dialog.json", new { title = SaveTitle }, maxNodes: 1500);
                await Act(TW(SaveTitle, new { automationId = "1001", controlType = "Edit" }), "type",
                    new { segments = new object[] { new { exportDir = true }, new { text = @"\line-items.csv" } } });
                await Act(TW(SaveTitle, new { automationId = "1", controlType = "Button" }), "click");
            });
            if (!ok) return;

            await Step("file.retrieve returns the CSV with the exact rows", async () =>
            {
                var f = await Call("file.retrieve", new { runId = _runId, pattern = @"^line-items\.csv$", timeoutMs = 15000, maxBytes = 1048576 });
                Expect(f["name"]!.GetValue<string>() == "line-items.csv", "name");
                var bytes = Convert.FromBase64String(f["base64"]!.GetValue<string>());
                Expect(f["size"]!.GetValue<long>() == bytes.Length, "size matches the bytes");
                var text = Encoding.UTF8.GetString(bytes);
                File.WriteAllText(Path.Combine(outDir, "line-items.csv"), text);
                var expected = string.Join("\r\n", ExpectedCsv) + "\r\n";
                Expect(text == expected, "the CSV matches the expected 12 rows exactly");
                await ExpectError(-32006, () => Call("file.retrieve", new { runId = _runId, pattern = @"^nothing\.csv$", timeoutMs = 500, maxBytes = 1048576 }));
            });

            await Step("the runner has no unmasked picture method: screenshot is method not found (-32601)", async () =>
            {
                await ExpectError(-32601, () => Call("screenshot", new { runId = _runId }));
            });

            await Step("look returns the snapshot and a masked, labelled PNG of the run's windows (AI repair's picture)", async () =>
            {
                // Every control whose name or value shows "1000-0001" (the detail box, the first cell) is covered.
                var r = await Call("look", new { runId = _runId, labelStart = 1, mask = new[] { "1000-0001" } });
                Expect(r["nodes"]!.AsArray().Count > 5, "the snapshot comes back");
                if (r["picture"] is null)
                {
                    Expect(false, $"a picture (got noPicture: {r["noPicture"]})");
                    return;
                }
                var png = Convert.FromBase64String(r["picture"]!["base64"]!.GetValue<string>());
                Expect(png.Length > 100 && png[0] == 0x89 && png[1] == 'P', "PNG signature");
                Expect(r["picture"]!["width"]!.GetValue<int>() <= 1280 && r["picture"]!["height"]!.GetValue<int>() <= 1280, "at most 1280 pixels on each side");
                Expect(r["picture"]!["masked"]!.GetValue<int>() >= 1, $"the controls showing the masked text are covered (masked {r["picture"]!["masked"]})");
                Expect(r["picture"]!["labels"]!.GetValue<int>() > 5, "the controls carry number labels");
                File.WriteAllBytes(Path.Combine(outDir, "look-main.png"), png);
            });

            await Step("a write control with write: true acts (Post)", async () =>
            {
                await Act(TW(MainTitle, new { automationId = "btnPost" }), "click", new { write = true });
                var detail = await Read(TW(MainTitle, new { automationId = "txtDetail" }));
                Expect(detail.EndsWith(" Posted", StringComparison.Ordinal), $"the first row is posted (got \"{detail}\")");
            });
        }
        finally
        {
            if (_results.Any(r => !r.Ok)) await CaptureFailure("main");
            await Step("run.end closes the app, deletes the export dir and releases the lock", async () =>
            {
                // run.end answers before the cleanup (close request, up to 3 s, stop, delete the folder): the answer
                // must come within the engine's 5 s, and the app and the folder go after it.
                var ended = Stopwatch.StartNew();
                await Call("run.end", new { runId = _runId });
                var answered = ended.Elapsed;
                Expect(answered < TimeSpan.FromSeconds(5), $"run.end answered within 5 s (took {answered.TotalSeconds:0.0} s)");
                if (pid > 0)
                {
                    var gone = await WaitForCleanup(pid, exportDir, ended, "run.end");
                    Observe($"run.end answered after {answered.TotalSeconds:0.0} s, the app and the export dir were gone after {gone.TotalSeconds:0.0} s");
                    await ExpectClosedByItself(pid);
                }
                else Expect(!Directory.Exists(exportDir), "the export dir is gone");
                await ExpectError(-32008, () => Call("snapshot", new { runId = _runId }));
            });
        }
    }

    /// <summary>The ERP Demo's vendor list (--vendors): a Win32 list view in details view with 300 vendors, more than
    /// the window shows. table.read returns every vendor by row index, with the list view's headers.</summary>
    private async Task VendorsFlow()
    {
        _runId = "vendors-" + Guid.NewGuid().ToString("N")[..8];
        await Step("table.read reads the vendor list (a Win32 list view) whole: 300 vendors by row index; maxRows 100 is the limit (-32009)", async () =>
        {
            await BeginRun(_runId, 60000);
            try
            {
                await Call("app.launch", new { runId = _runId, app = new { exe = appPath, args = new[] { "--vendors" } } });
                var list = TW("ERP Demo - Vendors", new { automationId = "lstVendors" });
                await Call("resolve", new { runId = _runId, target = list, timeoutMs = 30000 });
                var watch = Stopwatch.StartNew();
                var t = await Call("table.read", new { runId = _runId, target = list, maxRows = 1000, timeoutMs = 60000 });
                var columns = string.Join(",", t["columns"]!.AsArray().Select(c => c!.GetValue<string>()));
                Expect(columns == "Vendor,Name,City,Status", $"the headers are the list view's (got {columns})");
                var rows = t["rows"]!.AsArray().Select(r => string.Join(",", r!.AsArray().Select(c => c!.GetValue<string>()))).ToList();
                var expected = ExpectedVendors();
                Expect(rows.Count == expected.Count, $"{rows.Count} of {expected.Count} vendors were read");
                var wrong = rows.Zip(expected).Select((p, i) => (p, i)).FirstOrDefault(x => x.p.First != x.p.Second);
                Expect(rows.SequenceEqual(expected), $"row {wrong.i + 1} reads \"{wrong.p.First}\", not \"{wrong.p.Second}\"");
                Observe($"the vendor list: {rows.Count} rows in {watch.ElapsedMilliseconds} ms");
                var e = await ExpectError(-32009, () => Call("table.read", new { runId = _runId, target = list, maxRows = 100, timeoutMs = 60000 }));
                const string limit = "limit: the list has more than 100 rows (it says 300). Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first";
                Expect(e.RunnerMessage == limit, $"the limit sentence (got \"{e.RunnerMessage}\")");
            }
            catch
            {
                await CaptureFailure("vendors");
                throw;
            }
            finally
            {
                await Call("run.end", new { runId = _runId });
            }
        });
    }

    /// <summary>The ERP Demo's vendors as rows of Vendor,Name,City,Status (Vendors.All in desktop/erp-demo/VendorsForm.cs).</summary>
    private static List<string> ExpectedVendors()
    {
        string[] words = ["Acme", "Blue River", "Granite", "Harbor", "Summit", "Northwind", "Cedar"];
        string[] kinds = ["Paper", "Logistics", "Tools", "Foods", "Energy", "Metals"];
        string[] cities = ["Berlin", "Lyon", "Leeds", "Austin", "Osaka", "Porto", "Gdansk"];
        string[] statuses = ["Active", "On hold", "Closed"];
        return Enumerable.Range(1, 300).Select(i => string.Join(",",
            "V-" + i.ToString("0000", CultureInfo.InvariantCulture),
            $"{words[i % 7]} {kinds[i % 6]} {i.ToString("000", CultureInfo.InvariantCulture)}",
            cities[i % 7],
            statuses[i % 3])).ToList();
    }

    private async Task V2Smoke()
    {
        _runId = "v2-" + Guid.NewGuid().ToString("N")[..8];
        await Step("v2 build: Search became Find, Export moved to Reports with a confirmation", async () =>
        {
            await BeginRun(_runId, 60000);
            try
            {
                await Call("app.launch", new { runId = _runId, app = new { exe = appV2Path } });
                await SignIn("btnFind");
                await ExpectError(-32004, () => Call("resolve", new { runId = _runId, target = TW(MainTitle, new { automationId = "btnSearch" }), timeoutMs = 0 }));
                await Act(TW(MainTitle, new { controlType = "MenuItem", name = "File" }), "click");
                await Call("resolve", new { runId = _runId, target = T(new { controlType = "MenuItem", name = "Exit" }), timeoutMs = 5000 });
                await ExpectError(-32004, () => Call("resolve", new { runId = _runId, target = T(new { controlType = "MenuItem", name = "Export..." }), timeoutMs = 0 }));
                // Close the File menu: Escape is a navigation key, allowed without write: true even with a menu open.
                await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
                await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
                await Act(TW(MainTitle, new { controlType = "MenuItem", name = "Reports" }), "click");
                await Act(T(new { controlType = "MenuItem", name = "Export line items..." }), "click", timeoutMs: 5000);
                await Call("resolve", new { runId = _runId, target = TW("Confirm export", new { automationId = "btnConfirmExport" }), timeoutMs = 15000 });
                await SaveSnapshot("snapshot-v2-confirm.json", new { title = "Confirm export" });
            }
            catch
            {
                await CaptureFailure("v2");
                throw;
            }
            finally
            {
                await Call("run.end", new { runId = _runId });
            }
        });
    }

    /// <summary>
    /// A click on a menu that is open leaves it open. A version repaired after the v2 change clicked Reports twice, then
    /// waited for "Export line items...": the second click (a mouse click on the open menu) closed the menu, and the
    /// item never showed.
    /// </summary>
    private async Task V2MenuClicks()
    {
        _runId = "menu-" + Guid.NewGuid().ToString("N")[..8];
        var failedBefore = _results.Count(r => !r.Ok);
        var begun = false;
        var reports = TW(MainTitle, new { controlType = "MenuItem", name = "Reports" });
        var exportItem = T(new { controlType = "MenuItem", name = "Export line items..." });
        List<JsonNode> baseline = [];
        try
        {
            if (!await Step("menu (v2): run.begin, launch the v2 build, sign in", async () =>
                {
                    await BeginRun(_runId, 120000);
                    begun = true;
                    await Call("app.launch", new { runId = _runId, app = new { exe = appV2Path } });
                    await SignIn("btnFind");
                    baseline = await WaitWindows("after sign-in (menu)",
                        l => l.Any(w => Str(w, "title") == MainTitle) && !l.Any(w => Str(w, "title") == LoginTitle), print: false);
                }))
                return;

            await Step("menu: a click on the open Reports menu leaves it open, and so does an expand (mode repair)", async () =>
            {
                await Act(reports, "click");
                var list = await WaitWindows("after a click on Reports", l => NewWindows(l, baseline).Count > 0, print: false);
                Expect(NewWindows(list, baseline).Count > 0, "the first click opens the Reports drop-down");
                await Act(reports, "click");
                await Task.Delay(500);
                list = await WaitWindows("after a second click on Reports", _ => true);
                Expect(NewWindows(list, baseline).Count > 0, "the Reports drop-down is still open after the second click");
                await Call("resolve", new { runId = _runId, target = exportItem, timeoutMs = 0 });
                await Act(reports, "expand", new { mode = "repair" });
                await Task.Delay(500);
                list = await WaitWindows("after an expand on the open Reports menu", _ => true, print: false);
                Expect(NewWindows(list, baseline).Count > 0, "the Reports drop-down is still open after an expand");
                // Close the drop-down and leave the menu bar: two step-mode Escapes, as in the v2 smoke step.
                await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
                await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
                list = await WaitWindows("after two Escapes", l => NewWindows(l, baseline).Count == 0, print: false);
                Expect(NewWindows(list, baseline).Count == 0, "two Escapes close the Reports drop-down");
            });

            await Step("menu: click Reports, click Reports again, click Export line items...: its command runs (Confirm export opens)", async () =>
            {
                await Act(reports, "click");
                await Act(reports, "click");
                await Act(exportItem, "click", timeoutMs: 5000);
                await Call("resolve", new { runId = _runId, target = TW("Confirm export", new { automationId = "btnConfirmExport" }), timeoutMs = 15000 });
            });
        }
        finally
        {
            if (_results.Count(r => !r.Ok) > failedBefore && begun) await CaptureFailure("menu");
            if (begun)
            {
                try { await Call("run.end", new { runId = _runId }); }
                catch (Exception e) { Console.WriteLine($"    (run.end failed: {e.Message})"); }
            }
        }
    }

    // The repair agent's exploration on the v2 build: what repair mode may do (expand, Escape without a target, windows,
    // snapshot) and what real WinForms UI Automation shows while a menu drop-down or a dialog is open. Every OBSERVE line
    // records real behaviour (later fakes copy it); assertions are limited to what the protocol promises.
    private async Task V2Repair()
    {
        _runId = "repair-" + Guid.NewGuid().ToString("N")[..8];
        var failedBefore = _results.Count(r => !r.Ok);
        var begun = false;
        var appPid = 0;
        List<JsonNode> baseline = [];
        try
        {
            if (!await Step("repair (v2): run.begin, launch the v2 build, sign in", async () =>
                {
                    await BeginRun(_runId, 120000);
                    begun = true;
                    appPid = (await Call("app.launch", new { runId = _runId, app = new { exe = appV2Path } }))["pid"]!.GetValue<int>();
                    await SignIn("btnFind");
                    baseline = await WaitWindows("after sign-in (baseline)",
                        l => l.Any(w => Str(w, "title") == MainTitle) && !l.Any(w => Str(w, "title") == LoginTitle));
                    Expect(baseline.Count > 0 && Str(baseline[0], "title") == MainTitle, "the main window is listed first");
                    Expect(baseline[0]["foreground"]!.GetValue<bool>(), "the main window is the foreground window");
                }))
                return;

            var reports = TW(MainTitle, new { controlType = "MenuItem", name = "Reports" });
            JsonNode? dropDown = null;
            await Step("repair a: expand MenuItem \"Reports\" (mode repair) opens a drop-down window that windows lists", async () =>
            {
                await Act(reports, "expand", new { mode = "repair" });
                var list = await WaitWindows("after expand Reports", l => NewWindows(l, baseline).Count > 0);
                var added = NewWindows(list, baseline);
                foreach (var w in added) Observe($"new window after expand Reports: {Describe(w)}");
                dropDown = added.FirstOrDefault(w => Str(w, "className") != "SysShadow") ?? added.FirstOrDefault();
                Expect(dropDown is not null, "a new window of the run is listed while the drop-down is open");
                Observe($"drop-down window: {Describe(dropDown!)}; listed at index {list.IndexOf(dropDown!)} of {list.Count}");
                ObserveOwnership(appPid);
            });

            await Step("repair b: while the drop-down is open, MenuItem \"Export line items...\" shows in a snapshot", async () =>
            {
                var seenIn = new List<string>();
                var none = await SaveSnapshot("snapshot-repair-open-nowindow.json");
                var hasNone = HasNode(none, "MenuItem", "Export line items...");
                Observe($"snapshot without window selector: returned window title=\"{none["window"]!["title"]}\" exe={none["window"]!["exe"]}, root {NodeText(none, 0)}, {Nodes(none).Count} nodes, has MenuItem \"Export line items...\": {hasNone}");
                if (hasNone) seenIn.Add("snapshot without window");
                var main = await SaveSnapshot("snapshot-repair-open-main.json", new { title = MainTitle });
                var hasMain = HasNode(main, "MenuItem", "Export line items...");
                Observe($"snapshot of window {{title: \"{MainTitle}\"}}: {Nodes(main).Count} nodes, has MenuItem \"Export line items...\": {hasMain}{(hasMain ? $" (parent: {ParentText(main, "Export line items...")})" : "")}; Menu nodes: {Nodes(main).Count(n => Str(n, "controlType") == "Menu")}");
                if (hasMain) seenIn.Add("snapshot of the main window");
                if (dropDown is not null)
                {
                    var dd = await SaveSnapshot("snapshot-repair-open-dropdown.json", SelOf(dropDown));
                    var hasDd = HasNode(dd, "MenuItem", "Export line items...");
                    Observe($"snapshot of the drop-down window (selector {SelOf(dropDown).ToJsonString()}): returned title=\"{dd["window"]!["title"]}\", root {NodeText(dd, 0)}, nodes: {Brief(dd, 10)}");
                    if (hasDd) seenIn.Add("snapshot of the drop-down window");
                }
                Observe($"MenuItem \"Export line items...\" visible in: {(seenIn.Count == 0 ? "none" : string.Join(", ", seenIn))}");
                Expect(seenIn.Count > 0, "MenuItem \"Export line items...\" is visible in at least one snapshot");
            });

            await Step("repair c: key Escape (mode repair, no target) closes the drop-down; with no menu open it is refused", async () =>
            {
                await RepairEscape();
                var list = await WaitWindows("after one Escape", l => NewWindows(l, baseline).Count == 0);
                Expect(NewWindows(list, baseline).Count == 0, "the drop-down window is gone");
                // The bar may still be in menu mode with no drop-down. MainForm holds btnPost, so a repair-mode Escape
                // is refused unless the runner sees an open menu; the refusal reason tells whether it saw one.
                var seen = "";
                try
                {
                    await RepairEscape();
                    seen = "a menu (the repair Escape was allowed)";
                }
                catch (RunnerError e)
                {
                    Console.WriteLine($"    got {e.Code}: {e.RunnerMessage}");
                    seen = e.Code == -32003 && e.RunnerMessage.Contains("allowed only while a menu is open", StringComparison.Ordinal)
                        ? "no menu (the repair Escape was refused for the write control)"
                        : $"refused otherwise ({e.Code})";
                }
                Observe($"menu bar after one Escape, no drop-down: the runner's open-menu check sees {seen}");
                Expect(seen.StartsWith("no menu", StringComparison.Ordinal), "a repair-mode Escape on MainForm with no menu open is policy_refused (-32003)");
                // Is the menu bar still in menu mode (Reports highlighted)? Then Down reopens a drop-down.
                var reopened = await DownReopens("after one Escape", baseline);
                Observe($"menu mode after one Escape: {(reopened ? "yes (Down reopened a drop-down)" : "no (Down opened nothing)")}");
                if (reopened)
                {
                    await RepairEscape();
                    await WaitWindows("after Escape on the reopened drop-down", l => NewWindows(l, baseline).Count == 0);
                    // Leave menu mode with a step-mode Escape (repair mode may not, see above).
                    await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
                    var again = await DownReopens("after a repair Escape and a step-mode Escape", baseline);
                    Observe($"menu mode after the step-mode Escape: {(again ? "yes (Down reopened a drop-down)" : "no (Down opened nothing): the second Escape leaves the menu bar")}");
                }
                Observe($"Escapes needed to clean up: {await CloseNewWindows(baseline)}");
            });

            await Step("repair d: expanding Help while the Reports drop-down is open", async () =>
            {
                await Act(reports, "expand", new { mode = "repair" });
                await WaitWindows("after expand Reports (d)", l => NewWindows(l, baseline).Count > 0);
                await Act(TW(MainTitle, new { controlType = "MenuItem", name = "Help" }), "expand", new { mode = "repair" });
                await Task.Delay(500);
                var list = await WaitWindows("after expand Help", _ => true);
                var added = NewWindows(list, baseline);
                var reportsOpen = false;
                var helpOpen = false;
                for (var i = 0; i < added.Count; i++)
                {
                    var snap = await SaveSnapshot($"snapshot-repair-d-window{i}.json", SelOf(added[i]), maxNodes: 60);
                    var r = HasNode(snap, "MenuItem", "Export line items...");
                    var h = HasNode(snap, "MenuItem", "About");
                    reportsOpen |= r;
                    helpOpen |= h;
                    Observe($"new window {i} after expand Help: {Describe(added[i])}; root {NodeText(snap, 0)}; has \"Export line items...\": {r}, has \"About\": {h}");
                }
                var main = await SaveSnapshot("snapshot-repair-d-main.json", new { title = MainTitle });
                Observe($"main window tree after expand Help: has \"Export line items...\": {HasNode(main, "MenuItem", "Export line items...")}, has \"About\": {HasNode(main, "MenuItem", "About")}");
                Observe($"expanding Help while Reports is open: Reports drop-down {(reportsOpen ? "stays open" : "closed")}, Help drop-down {(helpOpen ? "open" : "not seen")}");
                Observe($"Escapes needed to clean up: {await CloseNewWindows(baseline)}");
            });

            await Step("repair e: click on a Button, key Enter, and Escape with a target are policy_refused (-32003)", async () =>
            {
                await ExpectError(-32003, () => Act(TW(MainTitle, new { controlType = "Button", name = "Find" }), "click", new { mode = "repair" }));
                await ExpectError(-32003, () => Call("act", new { runId = _runId, action = "key", value = "Enter", mode = "repair", timeoutMs = 5000 }));
                await ExpectError(-32003, () => Act(TW(MainTitle, new { automationId = "txtDateFrom" }), "key", new { value = "Escape", mode = "repair" }));
            });

            await Step("repair f1: the Confirm export dialog: windows, snapshot; Escape (mode repair) and a probe click on Continue are refused", async () =>
            {
                await OpenConfirmExport();
                var list = await WaitWindows("with Confirm export open", l => l.Any(w => Str(w, "title") == "Confirm export"));
                var confirm = list.FirstOrDefault(w => Str(w, "title") == "Confirm export");
                Expect(confirm is not null, "windows lists Confirm export");
                Observe($"Confirm export: index {list.IndexOf(confirm!)} of {list.Count}, {Describe(confirm!)}");
                var snap = await SaveSnapshot("snapshot-repair-confirm-nowindow.json");
                Observe($"snapshot without window selector: title=\"{snap["window"]!["title"]}\", nodes: {Brief(snap, 12)}");
                var mainF1 = await SaveSnapshot("snapshot-repair-confirm-mainform.json", new { title = MainTitle });
                Observe($"main-form snapshot with Confirm export open: {Nodes(mainF1).Count} nodes, has btnConfirmExport: {Nodes(mainF1).Any(n => Str(n, "automationId") == "btnConfirmExport")}, has Window \"Confirm export\": {HasNode(mainF1, "Window", "Confirm export")}");
                // G1: no menu is open, so a repair-mode Escape (which would press the dialog's Cancel) is refused.
                await ExpectError(-32003, () => Call("act", new { runId = _runId, action = "key", value = "Escape", mode = "repair", timeoutMs = 5000 }));
                // G5: Continue is a command in a dialog (ShowDialog gave the window an owner): refused whatever its words
                // (M4), before the write word "confirm" in its id and the dialog's title is read.
                var probe = await ExpectError(-32003, () => Act(TW("Confirm export", new { controlType = "Button", name = "Continue" }), "click", new { mode = "probe" }));
                Expect(probe.RunnerMessage.Contains("the target runs a command in a dialog", StringComparison.Ordinal),
                    $"the probe refusal names the dialog, not only the words (got \"{probe.RunnerMessage}\")");
                list = await WaitWindows("after the refused Escape and probe", l => l.Any(w => Str(w, "title") == "Confirm export"));
                Expect(list.Any(w => Str(w, "title") == "Confirm export"), "Confirm export is still open");
                Observe($"Escapes needed to clean up: {await CloseNewWindows(baseline)}");
            });

            await Step("repair f2: Continue opens the Save dialog; Escape (mode repair) is refused there", async () =>
            {
                // A Confirm export left open by f1 would stay behind a second one (the menu still works through UI
                // Automation while the dialog is modal), so start from the main window alone.
                await CloseNewWindows(baseline);
                await OpenConfirmExport();
                await Act(TW("Confirm export", new { controlType = "Button", name = "Continue" }), "click");
                await Call("resolve", new { runId = _runId, target = TW(SaveTitle, new { automationId = "1001", controlType = "Edit" }), timeoutMs = 15000 });
                var list = await WaitWindows("with the Save dialog open", l => l.Any(w => Str(w, "title") == SaveTitle));
                var save = list.FirstOrDefault(w => Str(w, "title") == SaveTitle);
                Expect(save is not null, "windows lists the Save dialog");
                Observe($"Save dialog: index {list.IndexOf(save!)} of {list.Count}, {Describe(save!)}");
                var snap = await SaveSnapshot("snapshot-repair-save-nowindow.json", maxNodes: 1500);
                Observe($"snapshot without window selector: title=\"{snap["window"]!["title"]}\", root {NodeText(snap, 0)}, {Nodes(snap).Count} nodes{(snap["truncated"]?.GetValue<bool>() == true ? " (truncated)" : "")}");
                var mainF2 = await SaveSnapshot("snapshot-repair-save-mainform.json", new { title = MainTitle }, maxNodes: 1500);
                Observe($"main-form snapshot with the Save dialog open: {Nodes(mainF2).Count} nodes, has Edit 1001: {Nodes(mainF2).Any(n => Str(n, "controlType") == "Edit" && Str(n, "automationId") == "1001")}");
                await ExpectError(-32003, () => Call("act", new { runId = _runId, action = "key", value = "Escape", mode = "repair", timeoutMs = 5000 }));
                Observe($"Escapes needed to clean up: {await CloseNewWindows(baseline)}");
            });

            await Step("repair g: a probe click on Button \"Find\" runs; a probe click on Post (a declared write control) is refused", async () =>
            {
                await Act(TW(MainTitle, new { controlType = "Button", automationId = "btnFind" }), "click", new { mode = "probe" });
                await ExpectError(-32003, () => Act(TW(MainTitle, new { automationId = "btnPost" }), "click", new { mode = "probe" }));
            });
        }
        finally
        {
            if (_results.Count(r => !r.Ok) > failedBefore && begun) await CaptureFailure("repair");
            if (begun)
            {
                try { await Call("run.end", new { runId = _runId }); }
                catch (Exception e) { Console.WriteLine($"    (run.end failed: {e.Message})"); }
            }
        }
    }

    /// <summary>
    /// The write gate as a bot of the app meets it: sign in, search, then Post the first row. With btnPost in the
    /// policy (the policy tool applied a recording's change file that clicked Post), a click on Post without write: true
    /// is refused with the policy's message and posts nothing, and the same click with write: true posts. With no write
    /// control in the policy (an app allowed by an earlier version), the click without write: true posts, as before.
    /// </summary>
    private async Task WriteGate(bool postProtected)
    {
        _runId = "write-gate-" + Guid.NewGuid().ToString("N")[..8];
        var begun = false;
        var post = TW(MainTitle, new { automationId = "btnPost" });
        var detail = TW(MainTitle, new { automationId = "txtDetail" });
        try
        {
            if (!await Step("write gate: run.begin, launch ErpDemo, sign in, search company 1000", async () =>
                {
                    await BeginRun(_runId, 120000);
                    begun = true;
                    await Call("app.launch", new { runId = _runId, app = new { exe = appPath } });
                    await SignIn("btnSearch");
                    await Act(TW(MainTitle, new { automationId = "cmbCompany" }), "select", new { value = "1000" });
                    await Act(TW(MainTitle, new { automationId = "btnSearch" }), "click");
                    var count = await Read(TW(MainTitle, new { automationId = "lblResultCount" }));
                    Expect(count == "12 line items", $"result count is \"12 line items\" (got \"{count}\")");
                }))
                return;
            if (postProtected)
            {
                await Step("write gate: Post without write: true is refused with the policy's message, and nothing is posted", async () =>
                {
                    var e = await ExpectError(-32003, () => Act(post, "click"));
                    Expect(e.RunnerMessage.EndsWith("the target is a declared write control and needs write: true", StringComparison.Ordinal),
                        $"the refusal names the declared write control (got \"{e.RunnerMessage}\")");
                    var shown = await Read(detail);
                    Expect(!shown.EndsWith(" Posted", StringComparison.Ordinal), $"the first row is not posted (got \"{shown}\")");
                });
                await Step("write gate: Post with write: true posts the first row", async () =>
                {
                    await Act(post, "click", new { write = true });
                    var shown = await Read(detail);
                    Expect(shown.EndsWith(" Posted", StringComparison.Ordinal), $"the first row is posted (got \"{shown}\")");
                });
            }
            else
            {
                await Step("write gate: with no write control in the policy, Post without write: true posts, as before", async () =>
                {
                    await Act(post, "click");
                    var shown = await Read(detail);
                    Expect(shown.EndsWith(" Posted", StringComparison.Ordinal), $"the first row is posted (got \"{shown}\")");
                });
            }
        }
        finally
        {
            if (_results.Any(r => !r.Ok) && begun) await CaptureFailure("write-gate");
            if (begun) await Step("write gate: run.end", () => Call("run.end", new { runId = _runId }));
        }
    }

    private async Task SignIn(string mainControlId)
    {
        await Call("resolve", new { runId = _runId, target = TW(LoginTitle, new { automationId = "txtUser" }), timeoutMs = 30000 });
        await Act(TW(LoginTitle, new { automationId = "txtUser" }), "type", new { value = "clerk" });
        await Act(TW(LoginTitle, new { automationId = "txtPassword" }), "type", new { value = Password });
        await Act(TW(LoginTitle, new { automationId = "btnSignIn" }), "click");
        await Call("resolve", new { runId = _runId, target = TW(MainTitle, new { automationId = mainControlId }), timeoutMs = 15000 });
    }

    private async Task OpenConfirmExport()
    {
        await Act(TW(MainTitle, new { controlType = "MenuItem", name = "Reports" }), "click");
        await Act(T(new { controlType = "MenuItem", name = "Export line items..." }), "click", timeoutMs: 5000);
        await Call("resolve", new { runId = _runId, target = TW("Confirm export", new { automationId = "btnConfirmExport" }), timeoutMs = 15000 });
    }

    private Task<JsonNode> RepairEscape() =>
        Call("act", new { runId = _runId, action = "key", value = "Escape", mode = "repair", timeoutMs = 5000 });

    /// <summary>Sends Down (step mode, no target) and reports whether a new window (a drop-down) appeared.</summary>
    private async Task<bool> DownReopens(string label, List<JsonNode> baseline)
    {
        try
        {
            await Call("act", new { runId = _runId, action = "key", value = "Down", timeoutMs = 5000 });
        }
        catch (RunnerError e)
        {
            Observe($"key Down (step mode, no target) {label}: refused {e.Code}: {e.RunnerMessage}");
            return false;
        }
        await Task.Delay(500);
        var list = await WaitWindows($"after key Down {label}", _ => true);
        return NewWindows(list, baseline).Count > 0;
    }

    /// <summary>Presses Escape (repair mode) until no window beyond the baseline is listed; returns how many it took.</summary>
    private async Task<int> CloseNewWindows(List<JsonNode> baseline)
    {
        for (var i = 0; i < 4; i++)
        {
            var list = await WaitWindows($"cleanup check {i}", l => NewWindows(l, baseline).Count == 0, ms: 1000, print: false);
            if (NewWindows(list, baseline).Count == 0) return i;
            // A step-mode Escape (a navigation key): repair mode may press Escape only while a menu is open.
            await Call("act", new { runId = _runId, action = "key", value = "Escape", timeoutMs = 5000 });
        }
        throw new InvalidOperationException("expected: four Escapes close every new window");
    }

    /// <summary>Polls windows until the condition holds or the time is up; prints the last list.</summary>
    private async Task<List<JsonNode>> WaitWindows(string label, Func<List<JsonNode>, bool> until, int ms = 3000, bool print = true)
    {
        var sw = Stopwatch.StartNew();
        List<JsonNode> list;
        while (true)
        {
            list = (await Call("windows", new { runId = _runId }))["windows"]!.AsArray().Select(n => n!).ToList();
            if (until(list) || sw.ElapsedMilliseconds >= ms) break;
            await Task.Delay(200);
        }
        if (print)
        {
            Observe($"windows {label}: {list.Count} entries");
            for (var i = 0; i < list.Count; i++) Observe($"  [{i}] {Describe(list[i])}");
        }
        return list;
    }

    private static List<JsonNode> NewWindows(List<JsonNode> list, List<JsonNode> baseline)
    {
        var known = baseline.Select(WindowKey).ToHashSet();
        return list.Where(w => !known.Contains(WindowKey(w))).ToList();
    }

    private static string WindowKey(JsonNode w) => $"{Str(w, "title")}|{Str(w, "automationId")}|{Str(w, "className")}";

    private static string Describe(JsonNode w) =>
        $"title=\"{Str(w, "title")}\" exe={Str(w, "exe")} automationId=\"{Str(w, "automationId")}\" className=\"{Str(w, "className")}\" foreground={w["foreground"]?.GetValue<bool>()}";

    /// <summary>A window selector from what windows reported: the exact title (or an empty one), automation id and class.</summary>
    private static JsonObject SelOf(JsonNode w)
    {
        var o = new JsonObject();
        if (Str(w, "title").Length > 0) o["title"] = Str(w, "title");
        else o["titlePattern"] = "^$";
        if (Str(w, "automationId").Length > 0) o["automationId"] = Str(w, "automationId");
        if (Str(w, "className").Length > 0) o["className"] = Str(w, "className");
        return o;
    }

    private static string Str(JsonNode? n, string key) => n?[key]?.GetValue<string>() ?? "";

    private static List<JsonNode> Nodes(JsonNode snap) => snap["nodes"]!.AsArray().Select(n => n!).ToList();

    private static bool HasNode(JsonNode snap, string controlType, string name) =>
        Nodes(snap).Any(n => Str(n, "controlType") == controlType && Str(n, "name") == name);

    private static string NodeText(JsonNode snap, int index)
    {
        var nodes = Nodes(snap);
        if (index >= nodes.Count) return "(none)";
        var n = nodes[index];
        return $"{Str(n, "controlType")} \"{Str(n, "name")}\" automationId=\"{Str(n, "automationId")}\" className=\"{Str(n, "className")}\"";
    }

    /// <summary>The nearest node above the named one with a smaller depth (its parent in the pruned tree).</summary>
    private static string ParentText(JsonNode snap, string name)
    {
        var nodes = Nodes(snap);
        var i = nodes.FindIndex(n => Str(n, "name") == name);
        var depth = nodes[i]["depth"]!.GetValue<int>();
        for (var j = i - 1; j >= 0; j--)
            if (nodes[j]["depth"]!.GetValue<int>() < depth) return $"{NodeText(snap, j)} at depth {nodes[j]["depth"]}";
        return "(none)";
    }

    private static string Brief(JsonNode snap, int max)
    {
        var nodes = Nodes(snap);
        var parts = nodes.Take(max).Select(n =>
            $"{n["depth"]}:{Str(n, "controlType")} \"{Str(n, "name")}\"{(Str(n, "automationId").Length > 0 ? "#" + Str(n, "automationId") : "")}");
        return string.Join("; ", parts) + (nodes.Count > max ? $"; ... ({nodes.Count} nodes)" : "");
    }

    /// <summary>What Win32 says about the app's top-level windows (owner, GUI thread): the runner's popup-menu
    /// ownership test relies on it.</summary>
    private static void ObserveOwnership(int pid)
    {
        try
        {
            var wins = Win32.VisibleWindowsOf(pid);
            foreach (var w in wins)
                Observe($"win32: hwnd=0x{w.Handle:X} title=\"{w.Title}\" class=\"{w.ClassName}\" GW_OWNER=0x{w.Owner:X} thread={w.Thread}");
            var main = wins.FirstOrDefault(w => w.Title == MainTitle);
            var popup = wins.FirstOrDefault(w => w.Title != MainTitle);
            if (main is null || popup is null)
            {
                Observe("win32: main window or drop-down not found");
                return;
            }
            Observe($"drop-down GW_OWNER=0x{popup.Owner:X} equals MainForm (0x{main.Handle:X}): {popup.Owner == main.Handle}; same GUI thread: {popup.Thread == main.Thread}");
        }
        catch (Exception e)
        {
            Observe($"win32: could not read the windows ({e.Message})");
        }
    }

    private static void Observe(string text) => Console.WriteLine($"    OBSERVE: {text}");

    private async Task LeaseExpiry()
    {
        _runId = "lease-" + Guid.NewGuid().ToString("N")[..8];
        await Step("an expired lease ends the run like run.end", async () =>
        {
            var exportDir = (await BeginRun(_runId, 5000))["exportDir"]!.GetValue<string>();
            var pid = (await Call("app.launch", new { runId = _runId, app = new { exe = appPath } }))["pid"]!.GetValue<int>();
            // The lease ends after 5 s, then the close request, up to 3 s of waiting, the stop and the delete follow.
            var lease = Stopwatch.StartNew();
            await Task.Delay(TimeSpan.FromSeconds(5));
            await WaitForCleanup(pid, exportDir, lease, "the lease's end", 5);
            await ExpectError(-32008, () => Call("run.heartbeat", new { runId = _runId }));
            var next = "after-" + _runId;
            await BeginRun(next, 5000);
            await Call("run.end", new { runId = next });
        });
    }

    private async Task WrongToken()
    {
        await Step("a wrong token gets HTTP 401 and no upgrade", async () =>
        {
            var status = await endpoint.Refused(true);
            Expect(status == HttpStatusCode.Unauthorized, $"401 (got {(int)status})");
            var none = await endpoint.Refused(false);
            Expect(none == HttpStatusCode.Unauthorized, $"401 without a token (got {(int)none})");
        });
    }

    // --- helpers ---

    private static object T(params object[] path) => new { path };

    private static object TW(string title, params object[] path) => new { window = new { title }, path };

    private Task<JsonNode> Call(string method, object? p = null) => _rpc.CallAsync(method, p);

    private Task<JsonNode> Act(object target, string action, object? extra = null, int timeoutMs = 10000)
    {
        var o = JsonSerializer.SerializeToNode(new { runId = _runId, target, action, timeoutMs })!.AsObject();
        if (extra is not null)
            foreach (var kv in JsonSerializer.SerializeToNode(extra)!.AsObject().ToList())
                o[kv.Key] = kv.Value?.DeepClone();
        return Call("act", o);
    }

    private async Task<string> Read(object target) => (await Act(target, "read"))["text"]!.GetValue<string>();

    private async Task<JsonNode> SaveSnapshot(string file, object? window = null, int maxNodes = 400)
    {
        var snap = await Call("snapshot", new { runId = _runId, window, maxNodes });
        File.WriteAllText(Path.Combine(outDir, file), snap.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        return snap;
    }

    private async Task CaptureFailure(string label)
    {
        try
        {
            // The runner's only picture, look's: masked as AI repair gets it.
            var look = await Call("look", new { runId = _runId, labelStart = 1 });
            if (look["picture"]?["base64"]?.GetValue<string>() is { } base64)
                File.WriteAllBytes(Path.Combine(outDir, $"failure-{label}.png"), Convert.FromBase64String(base64));
            await SaveSnapshot($"failure-{label}-snapshot.json", null, 1500);
        }
        catch (Exception e)
        {
            Console.WriteLine($"    (could not capture the failure state: {e.Message})");
        }
    }

    /// <summary>clipboard.read right after a copying act. UI Automation's Invoke may return before the app's click
    /// handler has copied, so a refusal for an unchanged clipboard is retried for a moment.</summary>
    private async Task<string> ReadClipboardAfterCopy()
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                return (await Call("clipboard.read", new { runId = _runId }))["text"]!.GetValue<string>();
            }
            catch (RunnerError e) when (attempt < 10 && e.Code == -32003 && e.RunnerMessage.Contains("has not changed", StringComparison.Ordinal))
            {
                await Task.Delay(200);
            }
        }
    }

    /// <summary>Puts Unicode text on the clipboard through Windows PowerShell (passed in the environment, never quoted
    /// into a command line).</summary>
    private static void SetClipboard(string text)
    {
        var psi = new ProcessStartInfo("powershell.exe") { UseShellExecute = false, CreateNoWindow = true };
        foreach (var a in new[] { "-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -Value $env:RPA_SCENARIO_CLIPBOARD" }) psi.ArgumentList.Add(a);
        psi.Environment["RPA_SCENARIO_CLIPBOARD"] = text;
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("powershell.exe did not start");
        if (!p.WaitForExit(30000) || p.ExitCode != 0) throw new InvalidOperationException("Set-Clipboard failed");
    }

    /// <summary>run.begin, retried while the runner is still cleaning up after the run before (runner_busy, -32001):
    /// every 300 ms for up to 15 s.</summary>
    private async Task<JsonNode> BeginRun(string runId, long leaseMs)
    {
        var waited = Stopwatch.StartNew();
        for (;;)
        {
            try
            {
                return await Call("run.begin", new { runId, leaseMs });
            }
            catch (RunnerError e) when (e.Code == -32001)
            {
                if (waited.Elapsed > TimeSpan.FromSeconds(15))
                    throw new InvalidOperationException($"expected: run.begin after the earlier run ended, but the runner stayed busy for {waited.Elapsed.TotalSeconds:0} s");
                await Task.Delay(300);
            }
        }
    }

    /// <summary>Polls every 200 ms, up to 15 s after <paramref name="since"/> started plus <paramref name="alreadyPassedS"/>
    /// seconds, until the app has ended and the export folder is gone. Returns the time since <paramref name="since"/>.</summary>
    private static async Task<TimeSpan> WaitForCleanup(int pid, string exportDir, Stopwatch since, string after, double alreadyPassedS = 0)
    {
        var limit = TimeSpan.FromSeconds(15 + alreadyPassedS);
        for (;;)
        {
            var appGone = ExitedNow(pid);
            var dirGone = !Directory.Exists(exportDir);
            if (appGone && dirGone) return since.Elapsed;
            if (since.Elapsed > limit)
                throw new InvalidOperationException("expected: the cleanup after " + after + " to finish, but after " +
                    $"{since.Elapsed.TotalSeconds:0.0} s " + (!appGone ? "the app had not ended" : "") + (!appGone && !dirGone ? " and " : "") + (!dirGone ? "the export dir was not deleted" : ""));
            await Task.Delay(200);
        }
    }

    private static bool ExitedNow(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return p.HasExited;
        }
        catch (ArgumentException)
        {
            return true;
        }
    }

    /// <summary>The runner's file log says how the app ended. Asserted where the log is readable: it is at
    /// ProgramData\RPA Runner\logs for the installed runner and the supervisor run.</summary>
    private async Task ExpectClosedByItself(int pid)
    {
        var logs = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "logs");
        string? line = null;
        for (var i = 0; i < 25 && line is null; i++)
        {
            if (Directory.Exists(logs))
                line = Directory.GetFiles(logs)
                    .SelectMany(f => { using var r = new StreamReader(new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)); return r.ReadToEnd().Split('\n'); })
                    .FirstOrDefault(l => l.Contains($"app pid={pid} ", StringComparison.Ordinal) && !l.Contains("app.launch", StringComparison.Ordinal));
            if (line is null) await Task.Delay(200);
        }
        // A runner started with another data directory writes its log elsewhere: nothing to read here, so say so.
        if (line is null && !Directory.Exists(logs))
        {
            Console.WriteLine($"    OBSERVE: no runner log under {logs}; how the app ended was not checked in the log");
            return;
        }
        Expect(line is not null, $"the runner's log says how the app (pid {pid}) ended");
        Console.WriteLine($"    LOG: {line!.Trim()}");
        Expect(line.Contains("closed by itself after the close request", StringComparison.Ordinal), "the ERP Demo closed by itself after the close request");
    }

    private static void Expect(bool condition, string what)
    {
        if (!condition) throw new ExpectationFailed($"expected: {what}");
    }

    private static async Task<RunnerError> ExpectError(int code, Func<Task> call)
    {
        try
        {
            await call();
        }
        catch (RunnerError e)
        {
            if (e.Code != code) throw new InvalidOperationException($"expected error {code}, got {e.Code}: {e.RunnerMessage}");
            Console.WriteLine($"    got {code}: {e.RunnerMessage}");
            return e;
        }
        throw new InvalidOperationException($"expected error {code}, but the call succeeded");
    }

    private async Task<bool> Step(string name, Func<Task> body)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            await body();
            _results.Add((name, true, null));
            Console.WriteLine($"PASS {name} ({sw.ElapsedMilliseconds} ms)");
            return true;
        }
        catch (Exception e)
        {
            _results.Add((name, false, e.Message));
            Console.WriteLine($"FAIL {name} ({sw.ElapsedMilliseconds} ms): {e.Message}");
            Console.WriteLine($"::error title=desktop scenario::{name}: {e.Message}");
            return false;
        }
    }
}

/// <summary>A few user32 calls for observations only (the scenario never acts through them).</summary>
internal static class Win32
{
    public sealed record Win(IntPtr Handle, string Title, string ClassName, IntPtr Owner, uint Thread);

    private delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);

    /// <summary>The process's visible top-level windows, front to back.</summary>
    public static List<Win> VisibleWindowsOf(int pid)
    {
        var list = new List<Win>();
        EnumWindows((h, _) =>
        {
            var thread = GetWindowThreadProcessId(h, out var p);
            if (p == (uint)pid && IsWindowVisible(h))
            {
                var cls = new StringBuilder(256);
                var title = new StringBuilder(256);
                GetClassName(h, cls, cls.Capacity);
                GetWindowText(h, title, title.Capacity);
                list.Add(new Win(h, title.ToString(), cls.ToString(), GetWindow(h, 4 /* GW_OWNER */), thread));
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }
}

/// <summary>An expectation of the scenario that did not hold. A sample probe records it as a verdict; anything else that
/// goes wrong (a dropped connection, a bug in the scenario) is no verdict.</summary>
internal sealed class ExpectationFailed(string message) : Exception(message);
