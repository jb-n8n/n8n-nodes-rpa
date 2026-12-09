using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json.Nodes;
using Rpa.Runner.Scenario;

// Drives a sample app (the WPF demo or the WebView2 demo) through the runner with what a bot does: sign in, search, read the
// grid, click a row, fill a detail form, check and uncheck, Save, and read the file the app wrote.
//
// Steps are checks: a step that fails fails the scenario. Probes try one thing a bot may want and record a verdict
// (works / does not work) from what they observed. Each probe has an expected verdict in ExpectedVerdicts, and the
// scenario fails when a verdict differs from it, in either direction, so CI is green only while the runner does what the
// support page (docs/reference/desktop-support.md) says. When the runner defects listed there are fixed, the verdicts
// flip and the table is updated on purpose. A few rows are recorded without a verdict (RecordedOnly): the scenario
// writes down what the runner returned and an issue says why it is not judged.
internal sealed partial class Scenario
{
    private const int RunLeaseMs = 120_000;
    private const int FirstTreeTimeoutMs = 60_000; // WebView2 builds the page's accessibility tree on the first request.
    private const int SignInTimeoutMs = 20_000;
    private const int ActTimeoutMs = 5_000;
    private const int ReadTimeoutMs = 1_500;
    private const int PageShowsMs = 5_000;          // How long a page text may take to show a state that did change.
    private const int FileTimeoutMs = 15_000;
    private const int MaxPageDownPresses = 40;
    private const int MinScreenshotColours = 16;
    private const string DemoDate = "2026-03-15";

    private sealed record Sample(string Kind, string Tech, string LoginTitle, string MainTitle, string GridId, string DateId,
        string CountText, int MatchingRows, string FirstRowName, object FirstRow, object FarRow, string FarRowName,
        string CompanyRowPath, string CellType, int MinWidth, int MinHeight)
    {
        public bool Wpf => Kind == "wpf";
    }

    private sealed record Verdict(string Probe, string Result, string Note);

    // The expected verdicts. A probe that varies between runs lists both, with why. The probes of check, uncheck, select,
    // the date input's fill and the reads of a check box and a combo box are "works" only: the runner reports their
    // success only once the control shows it (#120, #121, #122, #138).
    private const string Works = "works", Not = "does not work";
    private static readonly Dictionary<(string Kind, string Probe), (string[] Results, string Issue)> ExpectedVerdicts = new()
    {
        [("wpf", Probe_RowsInTree)] = ([Not], ""),                 // Row virtualization: only the rows in view exist.
        [("wpf", Probe_CellByOwnText)] = ([Not], ""),              // The row, its cell and the cell's text share one name.
        [("wpf", Probe_CompanyByText)] = ([Works], ""),
        [("wpf", Probe_CompanyByPosition)] = ([Works], ""),
        [("wpf", Probe_FarRow)] = ([Not], ""),
        [("wpf", Probe_ComboRead)] = ([Works], ""),
        [("wpf", Probe_CheckRead)] = ([Works], ""),
        [("wpf", Probe_CheckCheck)] = ([Works], ""),
        [("wpf", Probe_Uncheck)] = ([Works], ""),
        [("wpf", Probe_DateIso)] = ([Works], ""),
        // Depends on the image's culture: 3/15/2026 is 15 March only with US English.
        [("wpf", Probe_DateUs)] = ([Works, Not], ""),
        [("wpf", Probe_Scroll)] = ([Works], ""),
        [("wpf", Probe_Screenshot)] = ([Works], ""),
        [("wpf", Probe_ReadTable)] = ([Works], ""),                // All 500 rows, by scrolling the virtualized grid.
        [("wpf", Probe_ReadTableLimit)] = ([Works], ""),

        [("webview2", Probe_RowsInTree)] = ([Not], ""),            // Only the rows in view are in the tree.
        [("webview2", Probe_CellByOwnText)] = ([Works], ""),
        [("webview2", Probe_CompanyByText)] = ([Works], ""),
        [("webview2", Probe_CompanyByPosition)] = ([Works], ""),
        [("webview2", Probe_FarRow)] = ([Not], ""),
        [("webview2", Probe_Select)] = ([Works], ""),
        [("webview2", Probe_SelectAgain)] = ([Works], ""),
        [("webview2", Probe_ComboRead)] = ([Works], ""),
        [("webview2", Probe_CheckRead)] = ([Works], ""),
        [("webview2", Probe_CheckCheck)] = ([Works], ""),
        [("webview2", Probe_Uncheck)] = ([Works], ""),
        [("webview2", Probe_DateWhole)] = ([Works], ""),
        [("webview2", Probe_DateParts)] = ([Works], ""),
        // Returns the date the page saved, or fails saying the value and its parts disagree; never the earlier date.
        [("webview2", Probe_DateReadAfterParts)] = ([Works], "#247"),
        [("webview2", Probe_Scroll)] = ([Works], ""),
        // look sends no picture of this page at that point: a control it must cover is reported outside the window, and
        // look then sends none rather than one it could not cover (RepairPicture).
        [("webview2", Probe_Screenshot)] = ([Not], ""),
        [("webview2", Probe_ReadTable)] = ([Works], ""),
        [("webview2", Probe_ReadTableLimit)] = ([Works], ""),
    };

    // Rows recorded in the findings table without a verdict: what the runner returned is written down, and the scenario
    // does not pass or fail on it. Each names the issue that says why.
    private const string Recorded = "recorded";
    private static readonly Dictionary<(string Kind, string Probe), string> RecordedOnly = new(); // None at present.
    private const string Probe_DateReadAfterParts = "date input: read the whole field after typing its parts";

    /// <summary>The runner's failure of a read whose value its parts contradict (FieldParts.Disagree).</summary>
    private const string PartsDisagree = "the field's value and its parts disagree, so the value was not returned";
    private const string PartsDate = "2027-04-20";

    private const string Probe_RowsInTree = "grid: every matching row is in the tree";
    private const string Probe_CellByOwnText = "grid cell: read a cell by its own text";
    private const string Probe_CompanyByText = "grid cell: read the Company cell of a row, found by its text";
    private const string Probe_CompanyByPosition = "grid cell: read the Company cell of a row, found by its position";
    private const string Probe_FarRow = "grid: a row far down is found without scrolling";
    private const string Probe_Select = "combo box: select an item (first attempt)";
    private const string Probe_SelectAgain = "combo box: select an item (second attempt)";
    private const string Probe_ComboRead = "combo box: read the selection";
    private const string Probe_CheckRead = "check box: read whether it is checked";
    private const string Probe_CheckCheck = "check box: check";
    private const string Probe_Uncheck = "check box: uncheck";
    private const string Probe_DateIso = "date picker: type 2026-03-15";
    private const string Probe_DateUs = "date picker: type 3/15/2026";
    private const string Probe_DateWhole = "date input: type the whole date";
    private const string Probe_DateParts = "date input: type each part into its own field";
    private const string Probe_Scroll = "grid: scroll to a row far down with PageDown";
    private const string Probe_Screenshot = "picture of the window (look)";
    private const string Probe_ReadTable = "grid: read every row (readTable)";
    private const string Probe_ReadTableLimit = "grid: readTable with maxRows 100 fails at the limit and says why";

    private const int TableTimeoutMs = 60_000;
    private static readonly string[] WpfColumns = ["Id", "Name", "Company", "Status", "Balance"];
    private static readonly string[] WebColumns = ["Id", "Name", "Company", "Status"];

    private readonly List<(string Kind, Verdict Verdict)> _findings = [];

    private static Sample SampleOf(string kind) => kind switch
    {
        "wpf" => new Sample(kind, "WPF", "WPF Demo - Sign in", "WPF Demo - Customers", "gridCustomers", "dpRenewal", "100 customers", 100,
            "Customer 0005", new { controlType = "DataItem", name = "Customer 0005" }, new { controlType = "DataItem", name = "Customer 0500" }, "Customer 0500",
            "Text", "Custom", 900, 640),
        "webview2" => new Sample(kind, "WebView2", "WebView2 Demo", "WebView2 Demo", "tblCustomers", "dtRenewal", "60 customers", 60,
            "Customer 0005", new { automationId = "row5" }, new { automationId = "row300" }, "Customer 0300",
            "DataItem", "DataItem", 960, 760),
        _ => throw new ArgumentException("--sample is wpf or webview2"),
    };

    private async Task SampleFlow(string kind)
    {
        var s = SampleOf(kind);
        _runId = $"{kind}-" + Guid.NewGuid().ToString("N")[..8];
        var begun = false;
        var reachedEnd = false;
        try
        {
            if (!await Step($"{s.Tech}: run.begin and app.launch", async () =>
                {
                    File.WriteAllText(Path.Combine(outDir, "hello.json"), (await Call("hello")).ToJsonString());
                    await BeginRun(_runId, RunLeaseMs);
                    begun = true;
                    var pid = (await Call("app.launch", new { runId = _runId, app = new { exe = appPath } }))["pid"]!.GetValue<int>();
                    Expect(pid > 0, "pid");
                })) return;

            var login = (params object[] path) => TW(s.LoginTitle, path);
            var main = (params object[] path) => TW(s.MainTitle, path);

            if (!await Step($"{s.Tech}: the sign-in controls are found through UI Automation", async () =>
                {
                    await Call("resolve", new { runId = _runId, target = login(new { automationId = "txtUser" }), timeoutMs = FirstTreeTimeoutMs });
                    await SaveSnapshot($"snapshot-{kind}-login.json", new { title = s.LoginTitle }, 800);
                })) return;

            if (!await Step($"{s.Tech}: sign in; the password is typed, hidden in the snapshot, and the window changes", async () =>
                {
                    await Act(login(new { automationId = "txtUser" }), "type", new { value = "clerk" });
                    await Act(login(new { automationId = "txtPassword" }), "type", new { value = Password });
                    // The runner's own check of the fill: the field showed as many masked characters as were typed
                    // (a web page's bullets, a PasswordBox's document text), not only that the keys went out.
                    var typeLine = LastTypeLogLine();
                    Expect(typeLine.EndsWith(PasswordConfirmedNote, StringComparison.Ordinal), $"the runner's log says the password fill was confirmed (its line: \"{typeLine}\")");
                    var snap = await SaveSnapshot($"snapshot-{kind}-login-filled.json", new { title = s.LoginTitle }, 800);
                    var pwd = Nodes(snap).FirstOrDefault(n => Str(n, "automationId") == "txtPassword");
                    Expect(pwd is not null, "the password field is in the snapshot");
                    Expect(pwd!["valueHidden"]?.GetValue<bool>() == true && pwd["value"] is null, "the password field's node has valueHidden: true and no value");
                    await Act(login(new { automationId = "btnSignIn" }), "click");
                    await Call("resolve", new { runId = _runId, target = main(new { automationId = "txtSearch" }), timeoutMs = SignInTimeoutMs });
                })) return;
            await SaveSnapshot($"snapshot-{kind}-main.json", new { title = s.MainTitle }, 3000);

            await TableProbes(s);

            await Step($"{s.Tech}: search Granite: type, click Search, read the count", async () =>
            {
                await Act(main(new { automationId = "txtSearch" }), "type", new { value = "Granite" });
                await Act(main(new { automationId = "btnSearch" }), "click");
                var count = "";
                for (var i = 0; i < 20 && count != s.CountText; i++)
                {
                    try { count = await ReadWithin(s.Wpf ? main(new { automationId = "lblCount" }) : main(new { controlType = "Text", name = s.CountText }), ReadTimeoutMs); }
                    catch (RunnerError e) when (e.Code == -32004) { count = ""; }
                    if (count != s.CountText) await Task.Delay(250);
                }
                Expect(count == s.CountText, $"the count is \"{s.CountText}\" (got \"{count}\")");
            });

            await GridProbes(s);

            if (!await Step($"{s.Tech}: click a row; the detail form shows its name", async () =>
                {
                    await Act(main(new { automationId = s.GridId }, s.FirstRow), "click", timeoutMs: ActTimeoutMs);
                    var name = await Read(main(new { automationId = "txtName" }));
                    Expect(name == s.FirstRowName, $"the form shows the row's name (got \"{name}\")");
                })) return;

            if (!await Step($"{s.Tech}: fill the detail form (type, select)", async () =>
                {
                    await Act(main(new { automationId = "txtName" }), "type", new { value = "Ada Lovelace" });
                    await Act(main(new { automationId = "txtEmail" }), "type", new { value = "ada@example.test" });
                    if (s.Wpf) await Act(main(new { automationId = "cmbStatus" }), "select", new { value = "Paused" });
                    var name = await Read(main(new { automationId = "txtName" }));
                    Expect(name == "Ada Lovelace", $"the name box reads back (got \"{name}\")");
                    await Act(main(new { automationId = "txtOutDir" }), "type", new { segments = new object[] { new { exportDir = true } } });
                })) return;

            if (!s.Wpf)
            {
                // `select` on a web page's <select> (#138), twice, each time to another item than the list shows (the
                // row's status is Closed): the second choice must replace the first, and the file must say Paused.
                foreach (var (probe, item) in new[] { (Probe_Select, "Active"), (Probe_SelectAgain, "Paused") })
                    await Probe(s, probe, async () =>
                    {
                        await Act(main(new { automationId = "cmbStatus" }), "select", new { value = item });
                        var shown = await Read(main(new { automationId = "cmbStatus" }));
                        Expect(shown == item, $"the step succeeded and the list reads \"{shown}\", not \"{item}\"");
                        return $"{item} was chosen";
                    });
            }
            await Probe(s, Probe_ComboRead, async () =>
            {
                var shown = await Read(main(new { automationId = "cmbStatus" }));
                Expect(shown == "Paused", $"read returned \"{shown}\", not the selected item");
                return $"read returned \"{shown}\"";
            });

            // Check, then uncheck, and the file after the first Save must say vip false; then check again and the file after
            // the second Save must say vip true. WebView2's page also shows the state as text, which tells at once whether
            // the page took the change.
            await SetVip(s, true, firstTime: true);
            await Probe(s, Probe_CheckRead, async () =>
            {
                var shown = await Read(main(new { automationId = "chkVip" }));
                Expect(shown == "on", $"read returned \"{shown}\", not \"on\"");
                return $"read returned \"{shown}\"";
            });
            await SetVip(s, false, firstTime: true);

            // The write gate, as a step without write: true meets it. In a WebView2 app the page's elements belong to a
            // helper process and the window to the app, and the policy lists btnSave under the app: the click gate and the
            // key gate must both hold there, as they do for WPF. Nothing is saved: the next step finds one file, its own.
            await Step($"{s.Tech}: Save without write: true is refused, and so is Enter in a field of the form", async () =>
            {
                await ExpectError(-32003, () => Act(main(new { automationId = "btnSave" }), "click"));
                await ExpectError(-32003, () => Act(main(new { automationId = "txtName" }), "key", new { value = "Enter" }));
            });

            await Step($"{s.Tech}: Save; the file holds the row's id, what was typed, and vip false", async () =>
            {
                await Act(main(new { automationId = "btnSave" }), "click", new { write = true });
                var j = await FileWhere(kind, 1, f => f["vip"]?.GetValue<bool>() == false);
                ExpectCommon(j);
            });

            await SetVip(s, true, firstTime: false);

            var partsRead = await DateProbes(s);

            string? saved = null;
            var savedDate = s.Wpf ? DemoDate : PartsDate;
            await Step($"{s.Tech}: Save again; the file holds vip true and the date that was typed ({savedDate})", async () =>
            {
                await Act(main(new { automationId = "btnSave" }), "click", new { write = true });
                var j = await FileWhere(kind, 2, f => f["vip"]?.GetValue<bool>() == true);
                saved = j["renewal"]?.GetValue<string>();
                ExpectCommon(j);
                Expect(j["vip"]?.GetValue<bool>() == true, "vip is true");
                Expect(saved == savedDate, $"renewal is {savedDate} (got {j["renewal"]?.ToJsonString()})");
            });
            // The read right after the parts: the date the page saved, or the runner's sentence; never another date.
            if (partsRead is not null)
                Judge(s, Probe_DateReadAfterParts,
                    saved is not null && (partsRead == $"\"{saved}\"" || partsRead.Contains(PartsDisagree, StringComparison.Ordinal)),
                    saved is null
                        ? $"read returned {partsRead}; the page's date is not known (the file was not read)"
                        : partsRead == $"\"{saved}\""
                            ? $"read returned {partsRead}, the date the page saved"
                            : partsRead.Contains(PartsDisagree, StringComparison.Ordinal)
                                ? $"read failed: {PartsDisagree}"
                                : $"read returned {partsRead}, while the page saved \"{saved}\"");

            await ScrollProbe(s);

            await Probe(s, Probe_Screenshot, async () =>
            {
                var look = await Call("look", new { runId = _runId, labelStart = 1 });
                var base64 = look["picture"]?["base64"]?.GetValue<string>();
                Expect(base64 is not null, $"look sent a picture (got noPicture: {look["noPicture"]})");
                var png = Convert.FromBase64String(base64!);
                File.WriteAllBytes(Path.Combine(outDir, $"screenshot-{kind}.png"), png);
                var (w, h, colours) = Png.Describe(png);
                Expect(w >= s.MinWidth && h >= s.MinHeight, $"the picture is {w}x{h}, smaller than the window ({s.MinWidth}x{s.MinHeight})");
                Expect(colours >= MinScreenshotColours, $"the picture has {colours} colours: it looks blank");
                return $"{w}x{h}, {colours} colours";
            });
            reachedEnd = true;
        }
        catch (Exception e)
        {
            _results.Add(($"{s.Tech}: the scenario ran to its end", false, e.Message));
            Console.WriteLine($"FAIL {s.Tech}: the scenario stopped: {e.Message}");
            Console.WriteLine($"::error title=desktop scenario::{s.Tech}: {e.Message}");
        }
        finally
        {
            if (_results.Any(r => !r.Ok) && begun) await CaptureFailure(kind);
            if (begun) await Step($"{s.Tech}: run.end", () => Call("run.end", new { runId = _runId }));
            if (reachedEnd)
            {
                await Step($"{s.Tech}: every probe has the verdict the table expects", () => { CheckVerdicts(kind); return Task.CompletedTask; });
                await Step($"{s.Tech}: the demo password is in no snapshot and no runner log", () => { CheckNoPassword(); return Task.CompletedTask; });
            }
            WriteFindings(kind, s.Tech);
        }
    }

    private static void ExpectCommon(JsonNode j)
    {
        Expect(j["id"]?.GetValue<int>() == 5, $"id is the clicked row's, 5 (got {j["id"]?.ToJsonString()})");
        Expect(j["name"]?.GetValue<string>() == "Ada Lovelace", "name");
        Expect(j["email"]?.GetValue<string>() == "ada@example.test", "email");
        Expect(j["status"]?.GetValue<string>() == "Paused", "status");
    }

    /// <summary>The saved file, read again until it satisfies the condition (a web host writes it a moment after the click).</summary>
    private async Task<JsonNode> FileWhere(string kind, int number, Func<JsonNode, bool> condition)
    {
        var waited = System.Diagnostics.Stopwatch.StartNew();
        for (;;)
        {
            var f = await Call("file.retrieve", new { runId = _runId, pattern = @"^customer\.json$", timeoutMs = FileTimeoutMs, maxBytes = 1048576 });
            var text = Encoding.UTF8.GetString(Convert.FromBase64String(f["base64"]!.GetValue<string>()));
            File.WriteAllText(Path.Combine(outDir, $"customer-{kind}-{number}.json"), text);
            var j = JsonNode.Parse(text)!;
            if (condition(j) || waited.ElapsedMilliseconds > PageShowsMs)
            {
                Console.WriteLine($"    customer.json ({number}): {text}");
                return j;
            }
            await Task.Delay(300);
        }
    }

    /// <summary>Check or uncheck the VIP box. On WebView2 the page's text ("VIP: yes" or "VIP: no") shows whether the change
    /// took; the check and the first uncheck are probes, and the state is then made right (a Step), reading the text first:
    /// a click toggles, so it is made only when the box is in the other state.</summary>
    private async Task SetVip(Sample s, bool on, bool firstTime)
    {
        var box = TW(s.MainTitle, new { automationId = "chkVip" });
        if (s.Wpf)
        {
            // The first check and the first uncheck are probes: each is read back at once. The sample's box has two states
            // (it is not three-state), so there is no indeterminate probe. The step after it makes the state right for the
            // Save, whatever the probe saw.
            if (firstTime)
                await Probe(s, on ? Probe_CheckCheck : Probe_Uncheck, async () =>
                {
                    await Act(box, on ? "check" : "uncheck");
                    var shown = await Read(box);
                    Expect(shown == (on ? "on" : "off"), $"the step succeeded and a read returns \"{shown}\", not \"{(on ? "on" : "off")}\"");
                    return $"a read after it returned \"{shown}\"";
                });
            await Step($"WPF: {(on ? "check" : "uncheck")} the VIP box (the file after the next Save tells)", () => Act(box, on ? "check" : "uncheck"));
            return;
        }
        var want = on ? "VIP: yes" : "VIP: no";
        if (firstTime)
            await Probe(s, on ? Probe_CheckCheck : Probe_Uncheck, async () =>
            {
                await Act(box, on ? "check" : "uncheck");
                Expect(await WaitText(s, want), $"the step succeeded and the page still says \"{(on ? "VIP: no" : "VIP: yes")}\"");
                return "the page's state changed";
            });
        else await Act(box, "check");
        await Step($"WebView2: the VIP box is {(on ? "checked" : "unchecked")}", async () =>
        {
            if (!await WaitText(s, want, 300))
            {
                // Click toggles: only when the page says it is in the other state.
                var other = on ? "VIP: no" : "VIP: yes";
                Expect(await WaitText(s, other), "the page says neither \"VIP: yes\" nor \"VIP: no\"");
                await Act(box, "click", timeoutMs: ActTimeoutMs);
            }
            Expect(await WaitText(s, want), $"the page says \"{want}\"");
        });
    }

    private Task<bool> WaitText(Sample s, string text, int ms = PageShowsMs) => Shows(TW(s.MainTitle, new { controlType = "Text", name = text }), ms);

    /// <summary>The date probes. For WebView2, returns what a read of the whole field gave right after its parts were
    /// typed (quoted, or the runner's error), for the recorded row; null for WPF.</summary>
    private async Task<string?> DateProbes(Sample s)
    {
        var date = TW(s.MainTitle, new { automationId = s.DateId });
        async Task Reset()
        {
            // So that one probe's leftovers cannot make the next one right or wrong.
            try { await Act(date, "type", new { value = "" }, timeoutMs: ActTimeoutMs); }
            catch (RunnerError e) { Console.WriteLine($"    (the date field was not cleared: {e.RunnerMessage})"); }
        }
        if (s.Wpf)
        {
            await Reset();
            await Probe(s, Probe_DateUs, async () =>
            {
                await Act(date, "type", new { value = "3/15/2026" }, timeoutMs: ActTimeoutMs);
                var shown = await Read(date);
                Expect(ParsesAsDemoDate(shown), $"the field reads \"{shown}\" (culture {CultureInfo.CurrentCulture.Name})");
                return $"the field reads \"{shown}\" (culture {CultureInfo.CurrentCulture.Name})";
            });
            await Reset();
            await Probe(s, Probe_DateIso, async () =>
            {
                await Act(date, "type", new { value = DemoDate }, timeoutMs: ActTimeoutMs);
                var shown = await Read(date);
                Expect(ParsesAsDemoDate(shown), $"the field reads \"{shown}\"");
                return $"the field reads \"{shown}\"";
            });
            return null;
        }
        await Reset();
        await Probe(s, Probe_DateWhole, async () =>
        {
            await Act(date, "type", new { value = "03152026" }, timeoutMs: ActTimeoutMs);
            var shown = await Read(date);
            Expect(shown == DemoDate, $"the field reads \"{shown}\"");
            return $"the field reads \"{shown}\"";
        });
        // An empty fill cannot empty a web page's date input (the page keeps its date, and the step says so), so the parts
        // probe types another date than the probe before it: each part must change. The probe judges what the runner
        // confirms, each part's own fill; the saved file then shows the date the page holds (Save again).
        await Reset();
        await Probe(s, Probe_DateParts, async () =>
        {
            foreach (var (part, text) in new[] { ("Month", "04"), ("Day", "20"), ("Year", "2027") })
                await Act(TW(s.MainTitle, new { automationId = s.DateId }, new { controlType = "Spinner", name = $"{part} Renewal date" }), "type", new { value = text }, timeoutMs: ActTimeoutMs);
            return "each part's fill was confirmed on its part";
        });
        // The read of the whole field right after the parts, judged once the page's saved date is known (#247).
        try { return $"\"{await ReadWithin(date, PageShowsMs)}\""; }
        catch (RunnerError e) { return $"an error ({e.Message.ReplaceLineEndings(" ")})"; }
    }

    private static bool ParsesAsDemoDate(string shown) =>
        DateTime.TryParse(shown, CultureInfo.CurrentCulture, DateTimeStyles.None, out var d) && d.Date == new DateTime(2026, 3, 15);

    private async Task GridProbes(Sample s)
    {
        var snap = await SaveSnapshot($"snapshot-{s.Kind}-search.json", new { title = s.MainTitle }, 4000);
        var rows = Nodes(snap).Where(n => Str(n, "controlType") == "DataItem" && Str(n, "name").StartsWith("Customer ", StringComparison.Ordinal))
            .Select(n => Str(n, "name")).Distinct().ToList();
        var grid = new { automationId = s.GridId };
        await Probe(s, Probe_RowsInTree, () =>
        {
            Expect(rows.Count >= s.MatchingRows, $"{rows.Count} of {s.MatchingRows} matching rows are in the tree");
            return Task.FromResult($"all {rows.Count} rows are in the tree");
        });
        await Probe(s, Probe_CellByOwnText, async () =>
        {
            var cell = await Read(TW(s.MainTitle, grid, new { name = s.FirstRowName }));
            Expect(cell == s.FirstRowName, $"read \"{cell}\"");
            return $"read \"{cell}\"";
        });
        await Probe(s, Probe_CompanyByText, async () =>
        {
            var cell = await Read(TW(s.MainTitle, grid, s.FirstRow, new { controlType = s.CompanyRowPath, name = "Granite Tools" }));
            Expect(cell == "Granite Tools", $"read \"{cell}\"");
            return $"read \"{cell}\"";
        });
        await Probe(s, Probe_CompanyByPosition, async () =>
        {
            // Id, Name, Company: the third cell of the row (index counts the row's own children), found without knowing its text.
            var cell = await Read(TW(s.MainTitle, grid, s.FirstRow, new { controlType = s.CellType, index = 2 }));
            Expect(cell == "Granite Tools", $"read \"{cell}\"");
            return $"read \"{cell}\"";
        });
        await Probe(s, Probe_FarRow, async () =>
        {
            await Call("resolve", new { runId = _runId, target = TW(s.MainTitle, grid, s.FarRow), timeoutMs = ReadTimeoutMs });
            return $"{s.FarRowName} was found";
        });
    }

    /// <summary>
    /// table.read before the search: every customer (500 in WPF's grid, which virtualizes its rows, 300 in the web table),
    /// each row by its index, the scroll position put back; and with maxRows 100 the read fails with the limit sentence.
    /// </summary>
    private async Task TableProbes(Sample s)
    {
        var grid = TW(s.MainTitle, new { automationId = s.GridId });
        var total = s.Wpf ? 500 : 300;
        await Probe(s, Probe_ReadTable, async () =>
        {
            var watch = System.Diagnostics.Stopwatch.StartNew();
            var t = await Call("table.read", new { runId = _runId, target = grid, maxRows = 10000, timeoutMs = TableTimeoutMs });
            var columns = t["columns"]!.AsArray().Select(c => c!.GetValue<string>()).ToArray();
            var rows = t["rows"]!.AsArray().Select(r => r!.AsArray().Select(c => c!.GetValue<string>()).ToArray()).ToList();
            Expect(columns.SequenceEqual(s.Wpf ? WpfColumns : WebColumns), $"the headers are {string.Join(", ", columns)}");
            Expect(rows.Count == total, $"{rows.Count} of {total} rows were read");
            for (var i = 0; i < rows.Count; i++)
            {
                var id = (i + 1).ToString(CultureInfo.InvariantCulture);
                var name = $"Customer {(i + 1).ToString("0000", CultureInfo.InvariantCulture)}";
                Expect(rows[i].Length == columns.Length && rows[i][0] == id && rows[i][1] == name, $"row {i + 1} reads {string.Join(" | ", rows[i])}");
            }
            Expect(await Shows(TW(s.MainTitle, new { automationId = s.GridId }, s.FirstRow), ReadTimeoutMs), $"{s.FirstRowName} is in view again (the scroll position was put back)");
            return $"{rows.Count} rows, {columns.Length} columns in {watch.ElapsedMilliseconds} ms";
        });
        await Probe(s, Probe_ReadTableLimit, async () =>
        {
            var want = $"limit: the list has more than 100 rows (it says {total}). Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first";
            try
            {
                await Call("table.read", new { runId = _runId, target = grid, maxRows = 100, timeoutMs = TableTimeoutMs });
            }
            catch (RunnerError e) when (e.Code == -32009)
            {
                Expect(e.RunnerMessage == want, $"the runner said \"{e.RunnerMessage}\"");
                return e.RunnerMessage;
            }
            throw new ExpectationFailed("the read returned rows past maxRows instead of failing");
        });
    }

    /// <summary>Scrolls with the keys a bot may press without write: true. After the form is saved: the rows in the tree change.</summary>
    private async Task ScrollProbe(Sample s)
    {
        var grid = new { automationId = s.GridId };
        await Probe(s, Probe_Scroll, async () =>
        {
            // A WPF grid takes keys only once a cell is the current one: a click through UI Automation selects a row without that.
            if (s.Wpf) await Act(TW(s.MainTitle, grid, new { controlType = "Custom", name = s.FirstRowName }), "focus", timeoutMs: ActTimeoutMs);
            else await Act(TW(s.MainTitle, grid, s.FirstRow), "click", timeoutMs: ActTimeoutMs);
            for (var presses = 1; presses <= MaxPageDownPresses; presses++)
            {
                await Act(TW(s.MainTitle, grid), "key", new { value = "PageDown" }, timeoutMs: ActTimeoutMs);
                if (await Shows(TW(s.MainTitle, grid, s.FarRow), ReadTimeoutMs))
                    return $"{s.FarRowName} was in the tree after {presses} presses";
            }
            throw new ExpectationFailed($"{s.FarRowName} was not in the tree after {MaxPageDownPresses} presses");
        });
    }

    /// <summary>Whether the target appears within the time.</summary>
    private async Task<bool> Shows(object target, int ms)
    {
        try
        {
            await Call("resolve", new { runId = _runId, target, timeoutMs = ms });
            return true;
        }
        catch (RunnerError e) when (e.Code == -32004) { return false; }
    }

    private async Task<string> ReadWithin(object target, int ms) => (await Act(target, "read", timeoutMs: ms))["text"]!.GetValue<string>();

    /// <summary>Runs one probe and records its verdict from what it observed: it throws when the control did not do what a user expects.</summary>
    private async Task Probe(Sample s, string name, Func<Task<string>> body)
    {
        string result, note;
        try
        {
            note = await body();
            result = Works;
        }
        catch (Exception e) when (e is RunnerError or ExpectationFailed)
        {
            // Only these two are a verdict: the runner refused or failed the action (the note starts with its code), or the
            // control did not do what a user expects. Any other exception fails the scenario.
            note = e.Message.ReplaceLineEndings(" ");
            result = Not;
        }
        _findings.Add((s.Kind, new Verdict(name, result, note)));
        Console.WriteLine($"FINDING {s.Tech} | {name} | {result} | {note}");
    }

    /// <summary>Records a probe's verdict decided after it ran (from what the app saved later).</summary>
    private void Judge(Sample s, string name, bool works, string note)
    {
        var result = works ? Works : Not;
        _findings.Add((s.Kind, new Verdict(name, result, note)));
        Console.WriteLine($"FINDING {s.Tech} | {name} | {result} | {note}");
    }

    private void CheckVerdicts(string kind)
    {
        var problems = new List<string>();
        var ran = _findings.Where(f => f.Kind == kind).Select(f => f.Verdict).ToList();
        foreach (var v in ran)
        {
            if (v.Result == Recorded)
            {
                if (!RecordedOnly.ContainsKey((kind, v.Probe))) problems.Add($"\"{v.Probe}\" was recorded and is not a recorded row");
                continue;
            }
            if (!ExpectedVerdicts.TryGetValue((kind, v.Probe), out var expected)) problems.Add($"\"{v.Probe}\" ran and the table does not list it");
            else if (!expected.Results.Contains(v.Result))
                problems.Add($"\"{v.Probe}\" is \"{v.Result}\", the table expects {string.Join(" or ", expected.Results.Select(r => $"\"{r}\""))}{(expected.Issue == "" ? "" : " (" + expected.Issue + ")")}: {v.Note}");
        }
        foreach (var key in ExpectedVerdicts.Keys.Where(k => k.Kind == kind && !ran.Any(v => v.Probe == k.Probe)))
            problems.Add($"\"{key.Probe}\" is in the table and did not run");
        foreach (var key in RecordedOnly.Keys.Where(k => k.Kind == kind && !ran.Any(v => v.Probe == k.Probe && v.Result == Recorded)))
            problems.Add($"\"{key.Probe}\" is a recorded row and was not recorded");
        Expect(problems.Count == 0, string.Join("; ", problems));
    }

    /// <summary>The end of the runner's log line for a password fill it confirmed (FillCheck.PasswordConfirmedNote).</summary>
    private const string PasswordConfirmedNote = "(password field: as many characters as were typed)";

    private static string RunnerLogDir() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "logs");

    /// <summary>The runner's log line of the last <c>type</c> it performed (the runner writes it before it answers).</summary>
    private static string LastTypeLogLine()
    {
        var log = Path.Combine(RunnerLogDir(), "runner.log");
        if (!File.Exists(log)) return "";
        using var r = new StreamReader(new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete));
        return r.ReadToEnd().Split('\n').Select(l => l.TrimEnd()).LastOrDefault(l => l.Contains(" act Type ", StringComparison.Ordinal)) ?? "";
    }

    /// <summary>The demo password must be in no snapshot or other file the scenario saved, and in no log of the runner.</summary>
    private void CheckNoPassword()
    {
        var files = Directory.GetFiles(outDir).Where(f => !f.EndsWith(".png", StringComparison.Ordinal)).ToList();
        var logs = RunnerLogDir();
        if (Directory.Exists(logs)) files.AddRange(Directory.GetFiles(logs));
        foreach (var f in files)
        {
            using var r = new StreamReader(new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
            Expect(!r.ReadToEnd().Contains(Password, StringComparison.Ordinal), $"the password is in {Path.GetFileName(f)}");
        }
        Console.WriteLine($"    {files.Count} files checked");
    }

    private void WriteFindings(string kind, string tech)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"### {tech}").AppendLine();
        sb.AppendLine("| Control | Result | Issue | Note |").AppendLine("| --- | --- | --- | --- |");
        foreach (var f in _findings.Where(f => f.Kind == kind))
        {
            var issue = ExpectedVerdicts.TryGetValue((kind, f.Verdict.Probe), out var e) ? e.Issue
                : RecordedOnly.TryGetValue((kind, f.Verdict.Probe), out var r) ? r : "";
            sb.AppendLine($"| {f.Verdict.Probe} | {f.Verdict.Result} | {issue} | {f.Verdict.Note.Replace("|", "/")} |");
        }
        Console.WriteLine();
        Console.Write(sb.ToString());
        File.WriteAllText(Path.Combine(outDir, $"findings-{kind}.md"), sb.ToString());
    }
}

/// <summary>Just enough of PNG to tell a drawn window from a blank one: size and the number of distinct colours (8-bit RGB or RGBA).</summary>
internal static class Png
{
    public static (int Width, int Height, int Colours) Describe(byte[] png)
    {
        if (png.Length < 33 || png[0] != 0x89 || png[1] != 'P') throw new InvalidOperationException("not a PNG");
        int Be(int at) => (png[at] << 24) | (png[at + 1] << 16) | (png[at + 2] << 8) | png[at + 3];
        int width = 0, height = 0, type = 0, depth = 0, interlace = 0;
        using var idat = new MemoryStream();
        for (var at = 8; at + 8 <= png.Length;)
        {
            var len = Be(at);
            var name = Encoding.ASCII.GetString(png, at + 4, 4);
            if (name == "IHDR") { width = Be(at + 8); height = Be(at + 12); depth = png[at + 16]; type = png[at + 17]; interlace = png[at + 20]; }
            else if (name == "IDAT") idat.Write(png, at + 8, len);
            else if (name == "IEND") break;
            at += 12 + len;
        }
        if (depth != 8 || interlace != 0 || (type != 2 && type != 6)) throw new InvalidOperationException($"a PNG this check cannot read (depth {depth}, type {type}, interlace {interlace})");
        var bpp = type == 2 ? 3 : 4;
        var stride = width * bpp;
        idat.Position = 0;
        using var z = new ZLibStream(idat, CompressionMode.Decompress);
        var raw = new byte[(stride + 1) * height];
        z.ReadExactly(raw);
        var prev = new byte[stride];
        var cur = new byte[stride];
        var colours = new HashSet<int>();
        for (var y = 0; y < height; y++)
        {
            var filter = raw[y * (stride + 1)];
            Buffer.BlockCopy(raw, y * (stride + 1) + 1, cur, 0, stride);
            for (var i = 0; i < stride; i++)
            {
                int a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
                cur[i] = (byte)(cur[i] + filter switch
                {
                    0 => 0,
                    1 => a,
                    2 => b,
                    3 => (a + b) / 2,
                    4 => Paeth(a, b, c),
                    _ => throw new InvalidOperationException("bad PNG filter"),
                });
            }
            for (var x = 0; x < width && colours.Count < 4096; x++) colours.Add((cur[x * bpp] << 16) | (cur[x * bpp + 1] << 8) | cur[x * bpp + 2]);
            (prev, cur) = (cur, prev);
        }
        return (width, height, colours.Count);
    }

    private static int Paeth(int a, int b, int c)
    {
        var p = a + b - c;
        int pa = Math.Abs(p - a), pb = Math.Abs(p - b), pc = Math.Abs(p - c);
        return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
}
