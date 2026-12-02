using Rpa.Runner.Scenario;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

// Drives a sample app (the WPF demo or the WebView2 demo) through the runner with the step vocabulary a bot uses: sign in,
// search, pick a row, fill a detail form, Save, and read the file the app wrote. Steps are checks (they pass or fail the
// scenario). Probes record what the runner can and cannot do with a control (a FINDING line each, never a failure), and
// the findings are printed as a table at the end for docs/reference/desktop-support.md.
internal sealed partial class Scenario
{
    private sealed record Sample(string Tech, string LoginTitle, string MainTitle, string SearchText, string CountText, string FirstRow, string LastRow, int Rows);

    private readonly List<(string Tech, string Control, string Verdict, string Note)> _findings = [];

    private async Task SampleFlow(string kind)
    {
        var s = kind switch
        {
            "wpf" => new Sample("WPF", "WPF Demo - Sign in", "WPF Demo - Customers", "Granite", "100 customers", "Customer 0005", "Customer 0500", 500),
            "webview2" => new Sample("WebView2", "WebView2 Demo", "WebView2 Demo", "Granite", "60 customers", "Customer 0005", "Customer 0300", 300),
            _ => throw new ArgumentException("--sample is wpf or webview2"),
        };
        _runId = $"{kind}-" + Guid.NewGuid().ToString("N")[..8];
        string exportDir = "";
        var begun = false;
        var pid = 0;
        var main = (params object[] path) => TW(s.MainTitle, path);
        try
        {
            if (!await Step($"{s.Tech}: run.begin and app.launch", async () =>
                {
                    exportDir = (await BeginRun(_runId, 300000))["exportDir"]!.GetValue<string>();
                    begun = true;
                    pid = (await Call("app.launch", new { runId = _runId, app = new { exe = appPath } }))["pid"]!.GetValue<int>();
                    Expect(pid > 0, "pid");
                })) return;

            if (!await Step($"{s.Tech}: the sign-in controls are found through UI Automation", async () =>
                {
                    // WebView2 builds the page's accessibility tree when a client first asks for it.
                    await Call("resolve", new { runId = _runId, target = TW(s.LoginTitle, new { automationId = "txtUser" }), timeoutMs = 60000 });
                    await SaveSnapshot($"snapshot-{kind}-login.json", new { title = s.LoginTitle }, 800);
                })) return;

            if (!await Step($"{s.Tech}: sign in (type user and password, click Sign in)", async () =>
                {
                    await Act(TW(s.LoginTitle, new { automationId = "txtUser" }), "type", new { value = "clerk" });
                    await Act(TW(s.LoginTitle, new { automationId = "txtPassword" }), "type", new { value = Password });
                    await Act(TW(s.LoginTitle, new { automationId = "btnSignIn" }), "click");
                    await Call("resolve", new { runId = _runId, target = main(new { automationId = "txtSearch" }), timeoutMs = 20000 });
                })) return;
            await SaveSnapshot($"snapshot-{kind}-main.json", new { title = s.MainTitle }, 3000);

            await Step($"{s.Tech}: search {s.SearchText}: type, click Search, read the count", async () =>
            {
                await Act(main(new { automationId = "txtSearch" }), "type", new { value = s.SearchText });
                await Act(main(new { automationId = "btnSearch" }), "click");
                var count = "";
                for (var i = 0; i < 20 && count != s.CountText; i++)
                {
                    // An HTML text has no automation id (the page's span is a Text found by what it says); a WPF TextBlock has.
                    count = (await Act(kind == "wpf" ? main(new { automationId = "lblCount" }) : main(new { controlType = "Text", name = s.CountText }), "read", timeoutMs: 1500))["text"]!.GetValue<string>();
                    if (count != s.CountText) await Task.Delay(250);
                }
                Expect(count == s.CountText, $"the count is \"{s.CountText}\" (got \"{count}\")");
            });

            await GridProbes(s, kind);

            await Probe(s, "row: click a row to load the detail form", async () =>
            {
                await Act(main(new { automationId = kind == "wpf" ? "gridCustomers" : "tblCustomers" }, new { controlType = "DataItem", name = s.FirstRow }), "click", timeoutMs: 5000);
                var name = await Read(main(new { automationId = "txtName" }));
                Expect(name == s.FirstRow, $"the form shows the row's name (got \"{name}\")");
                return "the row was found by its name and the form loaded";
            });

            await Step($"{s.Tech}: fill the detail form (type, select)", async () =>
            {
                await Act(main(new { automationId = "txtName" }), "type", new { value = "Ada Lovelace" });
                await Act(main(new { automationId = "txtEmail" }), "type", new { value = "ada@example.test" });
                await Act(main(new { automationId = "cmbStatus" }), "select", new { value = "Paused" });
                var name = await Read(main(new { automationId = "txtName" }));
                Expect(name == "Ada Lovelace", $"the name box reads back (got \"{name}\")");
            });

            // The check box: `check` reports success. The WebView2 page shows the state as text ("VIP: yes"), which tells
            // whether the page really changed; the WPF app is checked through the file.
            var vip = kind == "wpf";
            await Act(main(new { automationId = "chkVip" }), "check");
            if (kind == "webview2")
            {
                vip = await Shows(main(new { controlType = "Text", name = "VIP: yes" }));
                _findings.Add((s.Tech, "check box: check", vip ? "works" : "does not work", vip ? "the page's state changed" : "the step succeeded, the page's check box stayed unchecked"));
                Console.WriteLine($"FINDING WebView2 | check box: check | {(vip ? "works" : "does not work")}");
                if (!vip)
                {
                    await Act(main(new { automationId = "chkVip" }), "click", timeoutMs: 5000);
                    vip = await Shows(main(new { controlType = "Text", name = "VIP: yes" }));
                    _findings.Add((s.Tech, "check box: click", vip ? "works" : "does not work", vip ? "the page's state changed" : "the page's check box stayed unchecked"));
                    Console.WriteLine($"FINDING WebView2 | check box: click | {(vip ? "works" : "does not work")}");
                }
            }

            await Probe(s, "read the combo box and the check box back", async () =>
            {
                var combo = await Read(main(new { automationId = "cmbStatus" }));
                var check = await Read(main(new { automationId = "chkVip" }));
                return $"combo box reads \"{combo}\", check box reads \"{check}\"";
            });

            var dateId = kind == "wpf" ? "dpRenewal" : "dtRenewal";
            await Probe(s, kind == "wpf" ? "date picker: type a date" : "date input: type the whole date", async () =>
            {
                await Act(main(new { automationId = dateId }), "type", new { value = kind == "wpf" ? "3/15/2026" : "03152026" }, timeoutMs: 5000);
                var shown = await Read(main(new { automationId = dateId }));
                if (kind == "webview2" && shown != "2026-03-15") throw new InvalidOperationException($"the control reads \"{shown}\" (the typed digits went to the focused part of the field)");
                return $"the control reads \"{shown}\"";
            });
            if (kind == "webview2")
                await Probe(s, "date input: type each part into its own field (month, day, year)", async () =>
                {
                    foreach (var (part, text) in new[] { ("Month", "03"), ("Day", "15"), ("Year", "2026") })
                        await Act(main(new { automationId = dateId }, new { controlType = "Spinner", name = $"{part} Renewal date" }), "type", new { value = text }, timeoutMs: 5000);
                    var shown = await Read(main(new { automationId = dateId }));
                    Expect(shown == "2026-03-15", $"the control reads \"{shown}\"");
                    return $"the control reads \"{shown}\"";
                });

            await Step($"{s.Tech}: Save to the run's export folder (type the folder, click Save with write: true)", async () =>
            {
                await Act(main(new { automationId = "txtOutDir" }), "type", new { segments = new object[] { new { exportDir = true } } });
                await Act(main(new { automationId = "btnSave" }), "click", new { write = true });
            });

            await Step($"{s.Tech}: the file the app wrote holds what the bot entered", async () =>
            {
                var f = await Call("file.retrieve", new { runId = _runId, pattern = @"^customer\.json$", timeoutMs = 15000, maxBytes = 1048576 });
                var text = Encoding.UTF8.GetString(Convert.FromBase64String(f["base64"]!.GetValue<string>()));
                File.WriteAllText(Path.Combine(outDir, $"customer-{kind}.json"), text);
                var j = JsonNode.Parse(text)!;
                Console.WriteLine($"    customer.json: {text}");
                Expect(j["name"]?.GetValue<string>() == "Ada Lovelace", "name");
                Expect(j["email"]?.GetValue<string>() == "ada@example.test", "email");
                Expect(j["status"]?.GetValue<string>() == "Paused", "status");
                Expect(j["vip"]?.GetValue<bool>() == vip, $"vip is {vip}");
                Observe($"renewal in the file: {j["renewal"]?.ToJsonString() ?? "null"}");
                // The WPF date picker took the typed date in every run. The web date input depends on which part of the field has the focus, so it is a finding there.
                if (kind == "wpf") Expect(j["renewal"]?.GetValue<string>() == "2026-03-15", "renewal");
            });

            await ScrollProbe(s, kind);

            await Probe(s, "screenshot of the window", async () =>
            {
                var png = Convert.FromBase64String((await Call("screenshot", new { runId = _runId }))["base64"]!.GetValue<string>());
                Expect(png.Length > 100 && png[0] == 0x89 && png[1] == 'P', "PNG signature");
                File.WriteAllBytes(Path.Combine(outDir, $"screenshot-{kind}.png"), png);
                return $"a PNG of {png.Length} bytes";
            });
        }
        finally
        {
            if (_results.Any(r => !r.Ok) && begun) await CaptureFailure(kind);
            if (begun) await Step($"{s.Tech}: run.end", () => Call("run.end", new { runId = _runId }));
            Console.WriteLine();
            Console.WriteLine("| Technology | Control | Result | Note |");
            Console.WriteLine("| --- | --- | --- | --- |");
            foreach (var f in _findings) Console.WriteLine($"| {f.Tech} | {f.Control} | {f.Verdict} | {f.Note} |");
        }
    }

    /// <summary>What the runner sees of the grid: how many rows exist as UI Automation elements, what their names are, and
    /// whether a row far down is reachable without scrolling and after a key press.</summary>
    private async Task GridProbes(Sample s, string kind)
    {
        var gridId = kind == "wpf" ? "gridCustomers" : "tblCustomers";
        var snap = await SaveSnapshot($"snapshot-{kind}-search.json", new { title = s.MainTitle }, 4000);
        var nodes = Nodes(snap);
        var kinds = nodes.GroupBy(n => Str(n, "controlType")).OrderByDescending(g => g.Count()).Select(g => $"{g.Key}={g.Count()}");
        Observe($"{s.Tech} snapshot after the search: {nodes.Count} nodes ({string.Join(", ", kinds)})");
        var items = nodes.Where(n => Str(n, "controlType") == "DataItem").Select(n => Str(n, "name")).ToList();
        Observe($"DataItem names: {items.Count}, first {string.Join(" | ", items.Take(8))}");
        Observe($"last {string.Join(" | ", items.TakeLast(3))}");
        var rowNames = items.Where(n => n.StartsWith("Customer ", StringComparison.Ordinal)).Distinct().ToList();
        _findings.Add((s.Tech, "grid or table: rows as elements", rowNames.Count == 0 ? "does not work" : "partly",
            $"{rowNames.Count} row elements named like a customer in the snapshot, of {(kind == "wpf" ? "100 matching rows (500 in all)" : "60 matching rows")}"));
        var matches = nodes.Where(n => Str(n, "name") == s.FirstRow).Select(n => $"{Str(n, "controlType")}/{Str(n, "className")}/depth {n["depth"]}").ToList();
        Observe($"elements named \"{s.FirstRow}\": {string.Join("; ", matches)}");
        var at = nodes.FindIndex(n => Str(n, "controlType") == "DataItem" && Str(n, "name") == s.FirstRow);
        if (at >= 0) Observe("after the first named DataItem: " + string.Join(" | ", nodes.Skip(at).Take(10).Select(n => $"{n["depth"]} {Str(n, "controlType")} '{Str(n, "name")}' id='{Str(n, "automationId")}'")));
        var grid = new { automationId = gridId };
        await Probe(s, "grid cell: read a cell by its text", async () =>
        {
            var cell = await Read(TW(s.MainTitle, grid, new { name = s.FirstRow }));
            return $"read \"{cell}\"";
        });
        await Probe(s, "grid cell: read the Company cell of one row (the row, then the cell)", async () =>
        {
            // WPF rows are named by their item and have no id; HTML rows carry the page's id (row5) and no name.
            var row = kind == "wpf" ? new { automationId = (string?)null, controlType = (string?)"DataItem", name = (string?)s.FirstRow } : new { automationId = (string?)"row5", controlType = (string?)null, name = (string?)null };
            var cell = await Read(TW(s.MainTitle, grid, row, new { controlType = kind == "wpf" ? "Text" : "DataItem", name = "Granite Tools" }));
            return $"read \"{cell}\"";
        });
        await Probe(s, "grid row far down: reachable without scrolling", async () =>
        {
            await Call("resolve", new { runId = _runId, target = TW(s.MainTitle, grid, new { controlType = "DataItem", name = s.LastRow }), timeoutMs = 1500 });
            return "found";
        });
    }

    /// <summary>Scrolls a grid with the keys a bot may press without write: true. After the form is saved: the realized
    /// rows change.</summary>
    private async Task ScrollProbe(Sample s, string kind)
    {
        var grid = new { automationId = kind == "wpf" ? "gridCustomers" : "tblCustomers" };
        await Probe(s, "grid: scroll to a row far down with PageDown (a key a bot may press without write: true)", async () =>
        {
            // A WPF grid takes the keys only once a cell is the current one: a click through UI Automation selects a row
            // without that, so the first cell is focused.
            await Act(TW(s.MainTitle, grid, new { controlType = kind == "wpf" ? "Custom" : "DataItem", name = s.FirstRow }), kind == "wpf" ? "focus" : "click", timeoutMs: 5000);
            for (var presses = 1; presses <= 40; presses++)
            {
                await Act(TW(s.MainTitle, grid), "key", new { value = "PageDown" }, timeoutMs: 5000);
                if (await Shows(TW(s.MainTitle, grid, new { controlType = "DataItem", name = s.LastRow })))
                {
                    var after = Nodes(await SaveSnapshot($"snapshot-{kind}-scrolled.json", new { title = s.MainTitle }, 4000));
                    var names = after.Where(n => Str(n, "controlType") == "DataItem" && Str(n, "name").StartsWith("Customer ", StringComparison.Ordinal)).Select(n => Str(n, "name")).Distinct().ToList();
                    return $"{s.LastRow} was reachable after {presses} presses; {names.Count} rows were in the tree then (first {names.FirstOrDefault()})";
                }
            }
            throw new InvalidOperationException($"{s.LastRow} was still not in the tree after 40 presses");
        });
    }

    /// <summary>Whether the target appears within a moment.</summary>
    private async Task<bool> Shows(object target)
    {
        try
        {
            await Call("resolve", new { runId = _runId, target, timeoutMs = 1500 });
            return true;
        }
        catch (RunnerError e) when (e.Code == -32004) { return false; }
    }

    private async Task Probe(Sample s, string control, Func<Task<string>> body)
    {
        try
        {
            var note = await body();
            _findings.Add((s.Tech, control, "works", note));
            Console.WriteLine($"FINDING {s.Tech} | {control} | works | {note}");
        }
        catch (Exception e)
        {
            var note = e.Message.ReplaceLineEndings(" ");
            _findings.Add((s.Tech, control, "does not work", note));
            Console.WriteLine($"FINDING {s.Tech} | {control} | does not work | {note}");
        }
    }
}
