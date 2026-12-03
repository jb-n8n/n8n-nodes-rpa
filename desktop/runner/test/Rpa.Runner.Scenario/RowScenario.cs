using System.Diagnostics;
using System.Globalization;
using System.Text.Json.Nodes;

// Row targets (an act whose target names a grid row by one column's value) on the four sample grids: the WPF demo's
// DataGrid (500 rows, virtualized), the WebView2 demo's web table (300), the ERP Demo's DataGridView (12 line items) and
// its vendor list (a Win32 list view, 300). Each app is launched with --pin-column, which adds a PIN column (made-up
// values, a credential-like header), so that the refusal of a hidden column is seen on a real control; without the flag
// the apps are as the other scenarios see them. On each: the row is found and one of its cells read, the time it took
// written down; a click on a found row acts on that row (not on the list view, whose rows show nothing when clicked);
// no row, several rows (with the count) and the PIN column are refused with the runner's sentences; a read of a row's
// PIN cell is refused; the value of a lookup that found nothing is in no runner log.

internal sealed partial class Scenario
{
    /// <summary>How long a row target's act may take: its lookup reads the whole list, like a table read.</summary>
    private const int RowActTimeoutMs = 60_000;

    /// <summary>A value no cell holds. The runner logs counts only, so it must be in no log after the lookup.</summary>
    private const string AbsentRowValue = "no-such-row-7f3a9c";

    // The runner's sentences (GridReader.NoRow, SeveralRows, HiddenColumn; the read of a hidden cell). A column is quoted.
    private static string NoRowSentence(string column) => $"row: no row of the list holds the value given in column \"{column}\"";

    private static string SeveralRowsSentence(int count, string column) =>
        $"row: {count.ToString(CultureInfo.InvariantCulture)} rows of the list hold the value given in column \"{column}\"; a row target acts on one row. " +
        "Narrow the list with the app's own search or filter first, or name the row by a column whose values are unique";

    private const string HiddenPinSentence = "policy_refused: a row target may not look in column \"PIN\": a table read leaves its values out (a password or credential-like field)";
    private const string HiddenReadSentence = "policy_refused: reading a password or credential field is not allowed";

    /// <summary>One grid's checks. Read: the row where <c>KeyColumn</c> is <c>KeyValue</c>, its <c>Cell</c> cell, which
    /// must read <c>CellText</c>; <c>Total</c> rows are read to find it. Click (when given): the row where
    /// <c>ClickColumn</c> is <c>ClickValue</c> (its <c>ClickCell</c> cell, else the row itself), after which
    /// <c>Shown</c> must read <c>ShownText</c>. Several: <c>SeveralCount</c> rows have <c>SeveralValue</c> in
    /// <c>SeveralColumn</c>.</summary>
    private sealed record RowCase(
        string Tech, string Title, object Grid, int Total,
        string KeyColumn, string KeyValue, string Cell, string CellText,
        string? ClickColumn, string? ClickValue, string? ClickCell, object? Shown, string? ShownText,
        string SeveralColumn, string SeveralValue, int SeveralCount);

    private static object RowTarget(RowCase c, string column, string equals, string? cell = null) =>
        TW(c.Title, c.Grid, cell is null ? new { row = (object)new { column, equals } } : new { row = (object)new { column, equals, cell } });

    private Task<JsonNode> RowAct(object target, string action) => Act(target, action, timeoutMs: RowActTimeoutMs);

    /// <summary>How long the app may take to show what a click on a row selected.</summary>
    private const int RowShownMs = 5_000;

    /// <summary>The sample app (WPF, WebView2) launched with --pin-column, signed in, then the row checks.</summary>
    private async Task SampleRowsFlow(string kind)
    {
        var s = SampleOf(kind);
        var c = s.Wpf
            ? new RowCase(s.Tech, s.MainTitle, new { automationId = s.GridId }, 500, "Id", "499", "Name", "Customer 0499",
                "Name", "Customer 0042", null, TW(s.MainTitle, new { automationId = "txtName" }), "Customer 0042", "Company", "Granite Tools", 100)
            : new RowCase(s.Tech, s.MainTitle, new { automationId = s.GridId }, 300, "Id", "299", "Name", "Customer 0299",
                "Name", "Customer 0042", null, TW(s.MainTitle, new { automationId = "txtName" }), "Customer 0042", "Company", "Granite Tools", 60);
        await InRowRun($"{kind}-rows", s.Tech, ["--pin-column"], async () =>
        {
            await Call("resolve", new { runId = _runId, target = TW(s.LoginTitle, new { automationId = "txtUser" }), timeoutMs = FirstTreeTimeoutMs });
            await Act(TW(s.LoginTitle, new { automationId = "txtUser" }), "type", new { value = "clerk" });
            await Act(TW(s.LoginTitle, new { automationId = "txtPassword" }), "type", new { value = Password });
            await Act(TW(s.LoginTitle, new { automationId = "btnSignIn" }), "click");
            await Call("resolve", new { runId = _runId, target = TW(s.MainTitle, new { automationId = s.GridId }), timeoutMs = SignInTimeoutMs });
        }, c);
    }

    /// <summary>The ERP Demo's line items (a DataGridView) with --pin-column: sign in, company 1000, Search, then the row
    /// checks; then its vendor list (--vendors --pin-column).</summary>
    private async Task ErpRowsFlow()
    {
        var items = new RowCase("ERP line items (DataGridView)", MainTitle, new { automationId = "gridResults" }, 12,
            "Document", "1000-0007", "Vendor", "Harbor Foods",
            "Document", "1000-0007", "Document", TW(MainTitle, new { automationId = "txtDetail" }), "1000-0007 2026-05-23 Harbor Foods 664.33 EUR Cleared",
            "Vendor", "Granite Tools", 3);
        await InRowRun("erp-rows", items.Tech, ["--pin-column"], async () =>
        {
            await Call("resolve", new { runId = _runId, target = TW(LoginTitle, new { automationId = "txtUser" }), timeoutMs = 30000 });
            await Act(TW(LoginTitle, new { automationId = "txtUser" }), "type", new { value = "clerk" });
            await Act(TW(LoginTitle, new { automationId = "txtPassword" }), "type", new { value = Password });
            await Act(TW(LoginTitle, new { automationId = "btnSignIn" }), "click");
            await Call("resolve", new { runId = _runId, target = TW(MainTitle, new { automationId = "cmbCompany" }), timeoutMs = 15000 });
            await Act(TW(MainTitle, new { automationId = "cmbCompany" }), "select", new { value = "1000" });
            await Act(TW(MainTitle, new { automationId = "btnSearch" }), "click");
            var count = await Read(TW(MainTitle, new { automationId = "lblResultCount" }));
            Expect(count == "12 line items", $"result count is \"12 line items\" (got \"{count}\")");
        }, items);

        var vendors = new RowCase("ERP vendor list (Win32 list view)", "ERP Demo - Vendors", new { automationId = "lstVendors" }, 300,
            "Vendor", "V-0250", "City", "Porto",
            null, null, null, null, null,
            "Status", "On hold", 100);
        await InRowRun("vendor-rows", vendors.Tech, ["--vendors", "--pin-column"], async () =>
        {
            await Call("resolve", new { runId = _runId, target = TW(vendors.Title, vendors.Grid), timeoutMs = 30000 });
        }, vendors);
    }

    /// <summary>One run: run.begin, the app launched with <paramref name="args"/>, <paramref name="open"/> (to the grid),
    /// the row checks, run.end. A failure before the checks fails one step and skips them.</summary>
    private async Task InRowRun(string label, string tech, string[] args, Func<Task> open, RowCase c)
    {
        _runId = label + "-" + Guid.NewGuid().ToString("N")[..8];
        var begun = false;
        var failedBefore = _results.Count(r => !r.Ok);
        try
        {
            if (!await Step($"{tech}: launched with {string.Join(" ", args)} and open at the grid", async () =>
                {
                    await BeginRun(_runId, RunLeaseMs);
                    begun = true;
                    var pid = (await Call("app.launch", new { runId = _runId, app = new { exe = appPath, args } }))["pid"]!.GetValue<int>();
                    Expect(pid > 0, "pid");
                    await open();
                })) return;
            await RowChecks(c);
        }
        finally
        {
            if (begun)
            {
                if (_results.Count(r => !r.Ok) > failedBefore) await CaptureFailure(label);
                await Step($"{tech}: run.end", () => Call("run.end", new { runId = _runId }));
            }
        }
    }

    private async Task RowChecks(RowCase c)
    {
        await Step($"{c.Tech}: a row target reads the {c.Cell} cell of the row where {c.KeyColumn} is {c.KeyValue}; the lookup reads all {c.Total} rows", async () =>
        {
            var watch = Stopwatch.StartNew();
            var text = (await RowAct(RowTarget(c, c.KeyColumn, c.KeyValue, c.Cell), "read"))["text"]!.GetValue<string>();
            var ms = watch.ElapsedMilliseconds;
            Expect(text == c.CellText, $"the cell reads \"{c.CellText}\" (got \"{text}\")");
            var line = LastRunnerLogLine(" row.find ");
            Expect(line.EndsWith($" rows={c.Total.ToString(CultureInfo.InvariantCulture)}", StringComparison.Ordinal), $"the runner's log says {c.Total} rows were read (its line: \"{line}\")");
            Observe($"{c.Tech}: the row where {c.KeyColumn} is {c.KeyValue} found among {c.Total} rows and its {c.Cell} cell read in {ms} ms");
        });

        if (c.ClickColumn is not null)
            await Step($"{c.Tech}: a click on the row where {c.ClickColumn} is {c.ClickValue} acts on that row", async () =>
            {
                await RowAct(RowTarget(c, c.ClickColumn, c.ClickValue!, c.ClickCell), "click");
                // The app shows the selection when it has handled the click: read until it does, or the time is up.
                var watch = Stopwatch.StartNew();
                var shown = await Read(c.Shown!);
                while (shown != c.ShownText && watch.ElapsedMilliseconds < RowShownMs)
                {
                    await Task.Delay(100);
                    shown = await Read(c.Shown!);
                }
                Expect(shown == c.ShownText, $"the app shows the row: \"{c.ShownText}\" (got \"{shown}\")");
            });

        await Step($"{c.Tech}: no row holds the value: row error (-32010) naming the column, and the value is in no runner log", async () =>
        {
            var e = await ExpectError(-32010, () => RowAct(RowTarget(c, c.KeyColumn, AbsentRowValue, c.Cell), "read"));
            Expect(e.RunnerMessage == NoRowSentence(c.KeyColumn), $"the runner said \"{e.RunnerMessage}\"");
            ExpectNotInRunnerLogs(AbsentRowValue);
        });

        await Step($"{c.Tech}: {c.SeveralCount} rows hold the value: row error (-32010) with the count, never the first of them", async () =>
        {
            var e = await ExpectError(-32010, () => RowAct(RowTarget(c, c.SeveralColumn, c.SeveralValue, c.Cell), "read"));
            Expect(e.RunnerMessage == SeveralRowsSentence(c.SeveralCount, c.SeveralColumn), $"the runner said \"{e.RunnerMessage}\"");
        });

        await Step($"{c.Tech}: a row target may not look in the PIN column: policy_refused (-32003)", async () =>
        {
            var e = await ExpectError(-32003, () => RowAct(RowTarget(c, "PIN", "0000", c.Cell), "read"));
            Expect(e.RunnerMessage == HiddenPinSentence, $"the runner said \"{e.RunnerMessage}\"");
        });

        await Step($"{c.Tech}: a read of a row's PIN cell is refused: policy_refused (-32003)", async () =>
        {
            var e = await ExpectError(-32003, () => RowAct(RowTarget(c, c.KeyColumn, c.KeyValue, "PIN"), "read"));
            Expect(e.RunnerMessage == HiddenReadSentence, $"the runner said \"{e.RunnerMessage}\"");
        });
    }

    /// <summary>The runner's last log line that holds <paramref name="marker"/> (the runner writes it before it answers).</summary>
    private static string LastRunnerLogLine(string marker)
    {
        var log = Path.Combine(RunnerLogDir(), "runner.log");
        if (!File.Exists(log)) return "";
        using var r = new StreamReader(new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete));
        return r.ReadToEnd().Split('\n').Select(l => l.TrimEnd()).LastOrDefault(l => l.Contains(marker, StringComparison.Ordinal)) ?? "";
    }

    private static void ExpectNotInRunnerLogs(string value)
    {
        var logs = RunnerLogDir();
        Expect(Directory.Exists(logs), $"the runner's logs are in {logs}");
        foreach (var f in Directory.GetFiles(logs))
        {
            using var r = new StreamReader(new FileStream(f, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete));
            Expect(!r.ReadToEnd().Contains(value, StringComparison.Ordinal), $"the value compared is not in {Path.GetFileName(f)}");
        }
    }
}
