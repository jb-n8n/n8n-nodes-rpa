using System.Text.Json.Nodes;
using Rpa.Runner.Core.Protocol;
using Rpa.Runner.Core.Ui;

namespace Rpa.Runner.Core.Tests;

public sealed class ServiceTests : IDisposable
{
    private readonly Harness _h = new();

    public void Dispose() => _h.Dispose();

    private static object Act(object target, string action, object? extra = null)
    {
        var o = JsonNode.Parse(System.Text.Json.JsonSerializer.Serialize(new { runId = Harness.RunId, target, action, timeoutMs = 0 }))!.AsObject();
        if (extra is not null)
            foreach (var kv in JsonNode.Parse(System.Text.Json.JsonSerializer.Serialize(extra))!.AsObject().ToList())
                o[kv.Key] = kv.Value?.DeepClone();
        return o;
    }

    private static object Id(string automationId) => Harness.T(new { automationId });

    [Fact]
    public void Hello_reports_protocol_version_os_and_session()
    {
        _h.Desktop.Session = new SessionState(true, true, false);
        var r = _h.Ok("hello", new { });
        Assert.Equal(1, r["protocol"]!.GetValue<int>());
        Assert.Equal("0.1.0-test", r["runner"]!["version"]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(r["runner"]!["os"]!.GetValue<string>()));
        Assert.True(r["runner"]!["session"]!["interactive"]!.GetValue<bool>());
        Assert.True(r["runner"]!["session"]!["locked"]!.GetValue<bool>());
    }

    [Fact]
    public void Methods_other_than_hello_and_run_begin_need_the_active_run_id()
    {
        foreach (var m in new[] { "run.heartbeat", "run.end", "app.launch", "snapshot", "isVisible", "resolve", "act", "windows", "file.retrieve", "clipboard.read", "look", "table.read" })
            _h.Err(m, new { runId = "nope" }, RpcErrors.NoRunCode);
        _h.Begin();
        _h.Err("snapshot", new { runId = "other" }, RpcErrors.NoRunCode);
        _h.Err("snapshot", new { }, RpcErrors.NoRunCode);
    }

    [Fact]
    public void Run_begin_twice_is_busy_and_run_end_releases()
    {
        _h.Begin();
        var e = _h.Err("run.begin", new { runId = "run-2", leaseMs = 30000 }, RpcErrors.RunnerBusyCode);
        Assert.Equal("runner_busy", e["data"]!["name"]!.GetValue<string>());
        _h.Ok("run.heartbeat", new { runId = Harness.RunId });
        _h.Ok("run.end", new { runId = Harness.RunId });
        Assert.False(Directory.Exists(_h.ExportDir));
        _h.Ok("run.begin", new { runId = "run-2", leaseMs = 30000 });
    }

    [Fact]
    public async Task Run_end_asks_the_apps_the_run_launched_to_close_and_stops_them_after_the_wait()
    {
        using var h = new Harness(realTime: false);
        h.BeginWithApp();
        var pid = h.Processes.Names.Keys.Single();
        h.Ok("run.end", new { runId = Harness.RunId });
        Assert.Equal([pid], h.Processes.CloseRequested);
        Assert.Empty(h.Processes.Killed);
        var done = h.Runs.WaitForCleanupAsync();
        for (var i = 0; i < 100 && !done.IsCompleted; i++)
        {
            h.Time!.Advance(TimeSpan.FromMilliseconds(100));
            await Task.WhenAny(done, Task.Delay(10));
        }
        await done.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal([pid], h.Processes.Killed);
    }

    [Fact]
    public void A_locked_or_unreachable_desktop_is_desktop_unavailable()
    {
        _h.Desktop.Session = new SessionState(true, true, true);
        _h.Err("run.begin", new { runId = Harness.RunId, leaseMs = 30000 }, RpcErrors.DesktopUnavailableCode);
        _h.Desktop.Session = new SessionState(true, false, true);
        _h.Begin();
        _h.Desktop.Session = new SessionState(true, false, false);
        var e = _h.Err("act", Act(Id("btnSignIn"), "click"), RpcErrors.DesktopUnavailableCode);
        Assert.Contains("input desktop", e["message"]!.GetValue<string>());
        _h.Desktop.Session = new SessionState(false, false, true);
        _h.Err("snapshot", new { runId = Harness.RunId }, RpcErrors.DesktopUnavailableCode);
        _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.DesktopUnavailableCode);
        // Heartbeat and end still work, so the run can be closed cleanly.
        _h.Ok("run.heartbeat", new { runId = Harness.RunId });
        _h.Ok("run.end", new { runId = Harness.RunId });
    }

    [Fact]
    public void App_launch_refuses_apps_not_in_the_policy()
    {
        _h.Begin();
        var e = _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "C:\\Windows\\notepad.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("notepad.exe", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Processes.Started);
    }

    [Fact]
    public void App_launch_starts_the_pinned_path_with_args_and_returns_the_pid()
    {
        _h.Begin();
        var r = _h.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe", args = new[] { "--ui", "v2" } } });
        Assert.True(r["pid"]!.GetValue<int>() > 0);
        var (path, args) = Assert.Single(_h.Processes.Started);
        Assert.Equal(_h.AppPath, path);
        Assert.Equal(["--ui", "v2"], args);
    }

    [Fact]
    public void App_launch_refuses_unlisted_arguments()
    {
        _h.Begin();
        _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe", args = new[] { "--evil" } } }, RpcErrors.PolicyRefusedCode);
        Assert.Empty(_h.Processes.Started);
    }

    [Fact]
    public void An_app_without_a_pin_starts_only_where_only_administrators_can_change_it()
    {
        _h.Begin();
        var folder = Path.GetDirectoryName(_h.AppPath)!;
        string Refusal(string why) =>
            $"policy_refused: application \"ErpDemo.exe\" at \"{_h.AppPath}\" is refused because {why}; install it where only administrators can change files, or pin its sha256 in the policy";

        // Someone other than an administrator can add files to its folder (or change a folder above it, which the
        // folder's answer covers), or can change the program: refused, and nothing starts.
        _h.Paths.NonAdmin[folder] = $"BUILTIN\\Users can create files or folders in \"{folder}\"";
        var e = _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.Equal(Refusal($"BUILTIN\\Users can create files or folders in \"{folder}\""), e["message"]!.GetValue<string>());
        _h.Paths.NonAdmin.Clear();
        _h.Paths.NonAdmin[_h.AppPath] = $"BOT\\bot can change or replace \"{_h.AppPath}\"";
        e = _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.Equal(Refusal($"BOT\\bot can change or replace \"{_h.AppPath}\""), e["message"]!.GetValue<string>());
        Assert.Empty(_h.Processes.Started);

        // Administrators only: it starts. Its folder and the program are what is asked about, at every launch.
        _h.Paths.NonAdmin.Clear();
        _h.Paths.AskedNonAdmin.Clear();
        _h.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } });
        Assert.Equal([folder, _h.AppPath], _h.Paths.AskedNonAdmin);
        Assert.Single(_h.Processes.Started);
    }

    [Fact]
    public void Allow_user_writable_does_not_let_an_app_without_a_pin_start_from_a_place_others_can_change()
    {
        using var h = new Harness();
        using var w = new Harness($$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(h.AppPath)}}, "allowUserWritable": true }] }
            """);
        w.Begin();
        var folder = Path.GetDirectoryName(h.AppPath)!;
        w.Paths.NonAdmin[folder] = "BUILTIN\\Users can create files or folders in it";
        var e = w.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.EndsWith("or pin its sha256 in the policy (allowUserWritable applies only to an app with a sha256 pin)", e["message"]!.GetValue<string>());
        Assert.Empty(w.Processes.Started);
    }

    [Fact]
    public void A_pinned_app_is_checked_by_its_hash_at_launch_and_refused_where_the_runner_s_user_can_replace_it()
    {
        using var probe = new Harness();
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(probe.AppPath)));
        using var h = new Harness($$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(probe.AppPath)}}, "sha256": "{{hash}}" }] }
            """);
        h.Begin();
        // The pin, checked at launch, is what holds the program; its place is not asked about.
        h.Paths.NonAdmin[Path.GetDirectoryName(probe.AppPath)!] = "BUILTIN\\Users can create files or folders in it";
        h.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } });
        Assert.Empty(h.Paths.AskedNonAdmin);
        // A file that changed after the policy was written no longer matches the pin, and does not start.
        File.WriteAllText(probe.AppPath, "changed");
        var e = h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("does not match the sha256 the policy pins", e["message"]!.GetValue<string>());
        File.WriteAllText(probe.AppPath, "fake");
        // Where the runner's own user can replace it, only with allowUserWritable.
        h.Paths.Writable = true;
        e = h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("replace", e["message"]!.GetValue<string>());
        Assert.Single(h.Processes.Started);
    }

    [Fact]
    public void App_launch_checks_the_pinned_hash_and_allows_user_writable_paths_only_when_the_policy_says_so()
    {
        using var probe = new Harness();
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(probe.AppPath)));
        string Policy(string sha) => $$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(probe.AppPath)}}, "sha256": "{{sha}}", "allowUserWritable": true }] }
            """;
        using (var good = new Harness(Policy(hash.ToLowerInvariant())))
        {
            File.WriteAllText(good.AppPath, "fake"); // same content as the probe's file
            good.Paths.Writable = true;
            good.Begin();
            good.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = probe.AppPath } });
        }
        using var bad = new Harness(Policy(new string('0', 64)));
        bad.Begin();
        bad.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Export_dirs_are_created_private()
    {
        _h.Begin();
        Assert.Contains(Path.GetFullPath(_h.ExportDir!), _h.Paths.Private);
        Assert.Contains(Path.GetFullPath(Path.Combine(_h.Root, "exports")), _h.Paths.Private);
    }

    [Theory]
    [InlineData("Win")]
    [InlineData("Win+R")]
    [InlineData("Win+2")]
    [InlineData("Ctrl+Escape")]
    [InlineData("Ctrl+Shift+Esc")]
    [InlineData("Alt+Tab")]
    [InlineData("Alt+Shift+Tab")]
    [InlineData("Alt+Esc")]
    public void Shell_chords_are_never_sent_even_with_write_true(string key)
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("txtUser"), "key", new { value = key, write = true }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("shell", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Ctrl+Shift+S")]
    [InlineData("Ctrl+Alt+S")]
    [InlineData("Shift+F11")]
    public void Gated_keys_also_gate_extra_modifiers(string key)
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("txtUser"), "key", new { value = key }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("gated", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void A_run_end_while_the_app_starts_stops_the_app()
    {
        _h.Begin();
        _h.Processes.OnStart = _ => _h.Runs.End(Harness.RunId);
        _h.Err("app.launch", new { runId = Harness.RunId, app = new { exe = "ErpDemo.exe" } }, RpcErrors.NoRunCode);
        Assert.Equal(_h.Processes.Paths.Keys, _h.Processes.Killed);
    }

    [Fact]
    public void Repair_mode_clicks_must_land_on_the_target_or_an_inert_part_of_it()
    {
        var w = _h.BeginWithApp();
        var row = w.Find("Row A");
        var inner = new FakeNode("Button", "Delete row", "btnRowDelete");
        row.Add(inner);
        var caption = new FakeNode("Text", "Row A text", "");
        row.Add(caption);
        _h.Desktop.InputReceiver = inner;
        _h.Err("act", Act(Harness.T(new { name = "Row A" }), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        _h.Desktop.InputReceiver = caption;
        _h.Ok("act", Act(Harness.T(new { name = "Row A" }), "click", new { mode = "repair" }));
    }

    [Fact]
    public void Keyboard_input_with_an_unknown_focus_is_never_sent()
    {
        _h.BeginWithApp();
        _h.Desktop.FocusUnknown = true;
        var e = _h.Err("act", Act(Id("txtUser"), "type", new { value = "typed-x", timeoutMs = 600 }), RpcErrors.TimeoutCode);
        Assert.Contains("keyboard focus", e["message"]!.GetValue<string>());
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "Tab", timeoutMs = 600 }), RpcErrors.TimeoutCode);
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_type_logs_how_the_driver_confirmed_a_password_fill_and_never_the_password()
    {
        using var h = new Harness(fileLog: true);
        h.BeginWithApp();
        h.Desktop.OnPerform = op => { op.Note?.Invoke(FillCheck.PasswordConfirmedNote); return null; };
        h.Ok("act", Act(Id("txtUser"), "type", new { value = "s3cret-pw" }));
        h.Desktop.OnPerform = op => { op.Note?.Invoke(FillCheck.PasswordNotConfirmableNote); return null; };
        h.Ok("act", Act(Id("txtUser"), "type", new { value = "s3cret-pw" }));
        h.Desktop.OnPerform = null;
        h.Ok("act", Act(Id("txtUser"), "type", new { value = "s3cret-pw" }));
        var lines = h.LogText().Split('\n').Where(l => l.Contains("act Type", StringComparison.Ordinal)).ToList();
        Assert.Equal(3, lines.Count);
        Assert.EndsWith($" ({FillCheck.PasswordConfirmedNote})", lines[0].TrimEnd());
        Assert.EndsWith($" ({FillCheck.PasswordNotConfirmableNote})", lines[1].TrimEnd());
        Assert.DoesNotContain("(", lines[2]);
        Assert.DoesNotContain("s3cret", h.LogText());
        // Neither the notes nor the failure name a length.
        foreach (var said in new[] { FillCheck.PasswordConfirmedNote, FillCheck.PasswordNotConfirmableNote, FillCheck.PasswordNotTaken })
            Assert.False(said.Any(char.IsDigit), said);
    }

    [Fact]
    public void A_password_field_s_value_and_document_text_are_never_read()
    {
        // A WinForms password box gives its password as its document text (text pattern), which a node's OtherTexts holds.
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        static void Secret(FakeNode n)
        {
            n.IsPassword = true;
            n.Value = "pw-value-secret";
            n.OtherTexts = ["pw-document-secret"];
        }
        var pwd = w.Find("txtPassword");
        Secret(pwd);
        pwd.ValueReads = pwd.OtherTextsReads = 0;
        var said = new List<string>
        {
            h.Ok("snapshot", new { runId = Harness.RunId }).ToJsonString(),
            h.Err("act", Act(Id("txtPassword"), "read"), RpcErrors.PolicyRefusedCode).ToJsonString(),
            h.Ok("act", Act(Id("txtPassword"), "type", new { value = "typed-pw" })).ToJsonString(),
            h.Err("resolve", new { runId = Harness.RunId, target = Harness.T(new { automationId = "txtPassword", name = "Other" }), timeoutMs = 0 }, RpcErrors.NotFoundCode).ToJsonString(),
        };
        w.Child("Edit", "Password", "txtPassword", Secret);
        var second = (FakeNode)w.GetChildren().Last();
        second.ValueReads = second.OtherTextsReads = 0;
        said.Add(h.Err("resolve", new { runId = Harness.RunId, target = Id("txtPassword"), timeoutMs = 0 }, RpcErrors.NotUniqueCode).ToJsonString());
        said.Add(h.LogText());
        Assert.Equal((0, 0), (pwd.ValueReads, pwd.OtherTextsReads));
        Assert.Equal((0, 0), (second.ValueReads, second.OtherTextsReads));
        foreach (var s in said)
        {
            Assert.DoesNotContain("secret", s);
            Assert.DoesNotContain("typed-pw", s);
        }
        var node = JsonNode.Parse(said[0])!["nodes"]!.AsArray().First(n => n!["automationId"]!.GetValue<string>() == "txtPassword")!;
        Assert.True(node["valueHidden"]!.GetValue<bool>());
        Assert.Null(node["value"]);
    }

    [Fact]
    public void A_key_without_a_target_and_an_unknown_focus_is_refused()
    {
        _h.BeginWithApp();
        _h.Desktop.Focused = null;
        var e = _h.Err("act", new { runId = Harness.RunId, action = "key", value = "Tab", timeoutMs = 500 }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("keyboard focus", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData(false, true, 1)]
    [InlineData(true, false, 1)]
    [InlineData(true, true, 2)]
    public void The_keyboard_receiver_check_fails_closed(bool foregroundKnown, bool expected, int focusPid)
    {
        var focused = new FakeNode("Edit", "x", "x", pid: 1);
        Assert.Throws<RetryableActionException>(() => KeyboardFocusCheck.Receiver(foregroundKnown, expected, focusPid, focused));
        Assert.Throws<RetryableActionException>(() => KeyboardFocusCheck.Receiver(true, true, 1, null));
        Assert.Same(focused, KeyboardFocusCheck.Receiver(true, true, 1, focused));
    }

    [Fact]
    public void Write_controls_need_write_true()
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("btnPost"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Contains("write: true", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
        _h.Ok("act", Act(Id("btnPost"), "click", new { write = true }));
        Assert.Single(_h.Desktop.Performed);
    }

    [Fact]
    public void A_double_click_is_gated_as_a_click_is()
    {
        // The write gate keys on the control, never on the action: a double click on a declared write control, on a
        // child of one, or landing on one, needs write: true exactly as a click does.
        var w = _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("btnPost"), "doubleClick"), RpcErrors.PolicyRefusedCode);
        Assert.Contains("write: true", e["message"]!.GetValue<string>());
        _h.Err("act", Act(Id("lblPostCaption"), "doubleClick"), RpcErrors.PolicyRefusedCode);
        _h.Desktop.InputReceiver = w.Find("btnPost");
        _h.Err("act", Act(Id("btnSignIn"), "doubleClick"), RpcErrors.PolicyRefusedCode);
        Assert.Empty(_h.Desktop.Performed);
        _h.Ok("act", Act(Id("btnSignIn"), "doubleClick", new { write = true }));
        _h.Desktop.InputReceiver = null;
        _h.Ok("act", Act(Id("btnPost"), "doubleClick", new { write = true }));
        Assert.Equal([ActionKind.DoubleClick, ActionKind.DoubleClick], _h.Desktop.Performed.Select(o => o.Action));
        Assert.Equal("btnPost", _h.Desktop.Performed[^1].Element.AutomationId);
    }

    [Fact]
    public void A_child_of_a_write_control_counts_as_the_write_control()
    {
        _h.BeginWithApp();
        _h.Err("act", Act(Id("lblPostCaption"), "click"), RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Input_that_would_land_on_a_write_control_is_refused()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.InputReceiver = w.Find("btnPost");
        _h.Err("act", Act(Id("btnSignIn"), "click"), RpcErrors.PolicyRefusedCode);
        _h.Ok("act", Act(Id("btnSignIn"), "click", new { write = true }));
    }

    [Fact]
    public void Input_that_would_land_in_another_application_is_refused()
    {
        _h.BeginWithApp();
        _h.Processes.Names[777] = "notepad.exe";
        _h.Desktop.InputReceiver = new FakeNode("Edit", "Text editor", "", 777);
        var e = _h.Err("act", Act(Id("btnSignIn"), "click", new { write = true }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("another application", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void Gated_keys_need_write_true_in_any_spelling()
    {
        _h.BeginWithApp();
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "ctrl+s" }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "F11" }), RpcErrors.PolicyRefusedCode);
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = "Control+S", write = true }));
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = "Tab" }));
        Assert.Equal("Tab", _h.Desktop.Performed[^1].Key!.ToString());
    }

    [Fact]
    public void Key_without_a_target_goes_to_the_focused_element_under_the_same_floor()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        _h.Ok("act", new { runId = Harness.RunId, action = "key", value = "Tab", timeoutMs = 0 });
        Assert.Equal("txtUser", _h.Desktop.Performed[^1].Element.AutomationId);
        _h.Err("act", new { runId = Harness.RunId, action = "key", value = "Enter", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        // The focus on a write control: even navigation needs write: true.
        _h.Desktop.Focused = w.Find("btnPost");
        _h.Err("act", new { runId = Harness.RunId, action = "key", value = "Tab", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        _h.Ok("act", new { runId = Harness.RunId, action = "key", value = "Enter", write = true, timeoutMs = 0 });
        _h.Err("act", new { runId = Harness.RunId, action = "click", timeoutMs = 0 }, RpcErrors.InvalidParams);
    }

    [Theory]
    [InlineData("Enter")]
    [InlineData("ctrl+enter")]
    [InlineData("Space")]
    [InlineData("Alt+P")]
    [InlineData("alt+1")]
    [InlineData("F10")]
    [InlineData("Alt")]
    [InlineData("Shift+F10")]
    [InlineData("Apps")]
    [InlineData("Ctrl+P")]
    [InlineData("Shift+Down")]
    public void Keys_other_than_navigation_need_write_true_while_the_run_has_a_write_control(string key)
    {
        var w = _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("txtUser"), "key", new { value = key }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("write control", e["message"]!.GetValue<string>());
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = key, write = true }));
        // Another window of the run holds the write control: still gated.
        var dialog = new FakeNode("Window", "Find", "dlgFind", w.ProcessId);
        dialog.Child("Edit", "Search for", "txtFind");
        _h.Desktop.Windows.Insert(0, dialog);
        _h.Desktop.Foreground = dialog;
        _h.Err("act", Act(Harness.T(new { automationId = "txtFind" }), "key", new { value = key }), RpcErrors.PolicyRefusedCode);
        // No write control anywhere in the run: no gate.
        _h.Desktop.Windows.Remove(w);
        _h.Ok("act", Act(Harness.T(new { automationId = "txtFind" }), "key", new { value = key }));
    }

    [Theory]
    [InlineData("Tab")]
    [InlineData("Shift+Tab")]
    [InlineData("Down")]
    [InlineData("left")]
    [InlineData("Home")]
    [InlineData("PageDown")]
    [InlineData("Escape")]
    public void Navigation_keys_need_no_write_flag(string key)
    {
        _h.BeginWithApp();
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = key }));
    }

    [Fact]
    public void An_open_menu_gates_arrows_and_enter()
    {
        var w = _h.BeginWithApp();
        var menu = new FakeNode("Menu", "Context", "", w.ProcessId);
        menu.Child("MenuItem", "Post", "mnuPostLine");
        _h.Desktop.Windows.Insert(0, menu);
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "Down" }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "Home" }), RpcErrors.PolicyRefusedCode);
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = "Escape" }));
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = "Down", write = true }));
        // A drop-down menu inside the main window counts too.
        _h.Desktop.Windows.Remove(menu);
        _h.Ok("act", Act(Id("txtUser"), "key", new { value = "Down" }));
        w.Child("Menu", "File", "mnuFileDropDown");
        _h.Err("act", Act(Id("txtUser"), "key", new { value = "Down" }), RpcErrors.PolicyRefusedCode);
    }

    [Theory]
    [InlineData("type")]
    [InlineData("select")]
    [InlineData("check")]
    [InlineData("uncheck")]
    [InlineData("doubleClick")]
    [InlineData("key")]
    public void Repair_mode_refuses_everything_but_read_and_navigate(string action)
    {
        _h.BeginWithApp();
        object extra = action switch
        {
            "type" or "select" => new { mode = "repair", value = "x" },
            "key" => new { mode = "repair", value = "Tab" },
            _ => new { mode = "repair" },
        };
        var e = _h.Err("act", Act(Id("txtUser"), action, extra), RpcErrors.PolicyRefusedCode);
        Assert.Contains("repair", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void Repair_mode_clicks_only_tabs_list_items_and_tree_items_and_never_write_controls()
    {
        _h.BeginWithApp();
        _h.Ok("act", Act(Harness.T(new { name = "Row A" }), "click", new { mode = "repair" }));
        _h.Ok("act", Act(Id("lstResults"), "expand", new { mode = "repair" }));
        _h.Ok("act", Act(Id("txtUser"), "read", new { mode = "repair" }));
        _h.Err("act", Act(Id("btnSignIn"), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("btnPost"), "focus", new { mode = "repair", write = true }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("txtUser"), "key", new { mode = "repair", value = "Ctrl+S", write = true }), RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Repair_mode_allows_Escape_without_target()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        // A menu drop-down of the main window is open (the main window holds a write control, so Escape needs it).
        var dropDown = new FakeNode("Menu", "Reports", "", w.ProcessId) { Owner = w };
        dropDown.Child("MenuItem", "Export line items...");
        _h.Desktop.Windows.Add(dropDown);
        var r = _h.Ok("act", new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 });
        Assert.Empty(r.AsObject());
        var op = Assert.Single(_h.Desktop.Performed);
        Assert.Equal("Escape", op.Key!.ToString());
        Assert.Equal("txtUser", op.Element.AutomationId);
    }

    [Fact]
    public void Repair_mode_refuses_Escape_with_the_focus_on_a_write_control()
    {
        var w = _h.BeginWithApp();
        // A drop-down of the window is open, so only the focused element's own check can refuse.
        _h.Desktop.Windows.Add(new FakeNode("Menu", "Reports", "", w.ProcessId) { Owner = w });
        _h.Desktop.Focused = w.Find("btnPost");
        var e = _h.Err("act", new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; repair mode never acts on it", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_needs_an_open_menu()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        var e = _h.Err("act", new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: in repair mode Escape could press a cancel button of this window, so it is allowed only while a menu is open",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
        // With a popup menu owned by the window open, Escape only closes the menu.
        var dropDown = new FakeNode("Menu", "Reports", "", w.ProcessId) { Owner = w };
        dropDown.Child("MenuItem", "Export line items...");
        _h.Desktop.Windows.Insert(0, dropDown);
        _h.Ok("act", new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 });
        Assert.Same(w, Assert.Single(_h.Desktop.Performed).Window);
    }

    private static object RepairEscape => new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 };

    [Fact]
    public void Repair_mode_Escape_does_not_count_a_menu_bar_as_an_open_menu()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        var bar = new FakeNode("MenuBar", "Application", "mainMenu");
        bar.Child("MenuItem", "Reports");
        w.Add(bar);
        w.Child("Menu", "Reports", "mnuReportsDropDown");
        var e = _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Contains("allowed only while a menu is open", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_needs_the_popup_menu_to_belong_to_its_window()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        // A popup menu of another run window (not the foreground, not owned by the main window).
        var other = new FakeNode("Window", "Find", "dlgFind", w.ProcessId);
        _h.Desktop.Windows.Add(other);
        _h.Desktop.Windows.Insert(0, new FakeNode("Menu", "Context", "", w.ProcessId) { Owner = other });
        _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_fails_closed_when_the_popup_cannot_be_read()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        _h.Desktop.Windows.Insert(0, new FakeNode("Menu", "Reports", "", w.ProcessId) { Owner = w, Gone = true });
        _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_allows_a_win32_popup_menu_owned_by_its_window()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        _h.Desktop.Windows.Insert(0, new FakeNode("Pane", "", "", w.ProcessId) { ClassName = "#32768", Owner = w });
        _h.Ok("act", RepairEscape);
        Assert.Single(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_is_refused_when_the_popup_closes_before_the_key_is_sent()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        var dropDown = new FakeNode("Menu", "Reports", "", w.ProcessId) { Owner = w };
        _h.Desktop.Windows.Insert(0, dropDown);
        _h.Desktop.BeforeInput = _ => _h.Desktop.Windows.Remove(dropDown);
        var e = _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Contains("allowed only while a menu is open", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_Escape_never_closes_a_dialog_even_without_a_write_control()
    {
        var main = _h.BeginWithApp();
        // G1: a dialog's Escape presses its cancel button, which may discard or cancel something the policy does not list.
        var dialog = new FakeNode("Window", "Export options", "OptionsForm");
        dialog.Child("Button", "Next", "btnNext").Child("Button", "Discard", "btnDiscard");
        main.Add(dialog);
        _h.Desktop.Windows.Insert(0, dialog);
        _h.Desktop.Foreground = dialog;
        _h.Desktop.Focused = dialog.Find("btnNext");
        var e = _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Contains("allowed only while a menu is open", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_never_moves_the_focus()
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Act(Id("txtUser"), "focus", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: repair mode allows only expand, read, Escape without a target, and click on tabs, list items and tree items", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_never_chooses_a_combo_box_item()
    {
        var w = _h.BeginWithApp();
        var combo = new FakeNode("ComboBox", "Company code", "cmbCompany");
        var list = new FakeNode("List", "", "");
        list.Child("ListItem", "2000", "");
        combo.Add(list);
        w.Add(combo);
        var e = _h.Err("act", Act(Harness.T(new { automationId = "cmbCompany" }, new { name = "2000" }), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: repair mode never chooses an item of a combo box: that changes a form value", e["message"]!.GetValue<string>());
        // A Win32 combo drop-down is a list of class ComboLBox (a window of its own).
        var drop = new FakeNode("List", "", "", w.ProcessId) { ClassName = "ComboLBox" };
        drop.Child("ListItem", "3000", "");
        _h.Desktop.Windows.Add(drop);
        _h.Err("act", Act(Harness.T(new { name = "3000" }), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("MenuItem", "Save as...", "", "expand", "save", "Save as...")]
    [InlineData("MenuItem", "Tools", "mnuApproveAll", "expand", "approve", "mnuApproveAll")]
    [InlineData("TabItem", "Approve", "", "click", "approve", "Approve")]
    [InlineData("ListItem", "OK", "", "click", "ok", "OK")]
    [InlineData("ListItem", "Speichern", "", "click", "speichern", "Speichern")]
    [InlineData("TabItem", "Enregistrer sous...", "", "click", "enregistrer", "Enregistrer sous...")]
    [InlineData("MenuItem", "Guardar", "", "expand", "guardar", "Guardar")]
    [InlineData("ListItem", "保存(S)", "", "click", "保存", "保存(S)")]
    [InlineData("TabItem", "", "tabL\u00f6schen", "click", "l\u00f6schen", "tabL\u00f6schen")]
    public void Repair_mode_never_acts_on_what_reads_like_a_write(string type, string name, string id, string action, string word, string text)
    {
        var w = _h.BeginWithApp();
        w.Child(type, name, id);
        var target = id.Length > 0 ? Harness.T(new { automationId = id }) : Harness.T(new { controlType = type, name });
        var e = _h.Err("act", Act(target, action, new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: the target's name or automation id reads like a write (\"{word}\" in \"{text}\"); repair mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("TabItem", "Archive all", "", "click", "archive", "Archive all")]
    [InlineData("TabItem", "Abbrechen", "", "click", "abbrechen", "Abbrechen")]
    [InlineData("TabItem", "Annuler tout", "", "click", "annuler", "Annuler tout")]
    [InlineData("MenuItem", "Cerrar sesi\u00f3n", "", "expand", "cerrar sesi\u00f3n", "Cerrar sesi\u00f3n")]
    [InlineData("ListItem", "\u30ad\u30e3\u30f3\u30bb\u30eb", "", "click", "\u30ad\u30e3\u30f3\u30bb\u30eb", "\u30ad\u30e3\u30f3\u30bb\u30eb")]
    [InlineData("ListItem", "", "lstRejected_reject", "click", "reject", "lstRejected_reject")]
    [InlineData("MenuItem", "Sign\u200b out", "", "expand", "sign out", "Sign out")]
    [InlineData("MenuItem", "\u0421ancel order", "", "expand", "cancel order", "\u0421ancel order")]
    [InlineData("TreeItem", "Discard changes", "", "click", "discard changes", "Discard changes")]
    public void Repair_mode_never_acts_on_what_reads_destructive(string type, string name, string id, string action, string word, string text)
    {
        // A tab, list item or menu named so may act when it is selected or opened (a kept menu or selection replays in
        // repair mode on a control nobody approved yet).
        var w = _h.BeginWithApp();
        w.Child(type, name, id);
        var target = id.Length > 0 ? Harness.T(new { automationId = id }) : Harness.T(new { controlType = type, name });
        var e = _h.Err("act", Act(target, action, new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: the target's name or automation id reads like it deletes, cancels, rejects or signs out (\"{word}\" in \"{text}\"); repair mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    /// <summary>A dialog of the run in front of the main window, nested in its tree as UI Automation shows it.</summary>
    private FakeNode Dialog(FakeNode main, string title, string id, params (string Type, string Name, string Id)[] children)
    {
        var dialog = new FakeNode("Window", title, id);
        foreach (var c in children) dialog.Child(c.Type, c.Name, c.Id);
        main.Add(dialog);
        _h.Desktop.Windows.Insert(0, dialog);
        _h.Desktop.Foreground = dialog;
        return dialog;
    }

    private static object Probe(object target, string action = "click", object? extra = null) => Act(target, action, extra ?? new { mode = "probe" });

    [Fact]
    public void Probe_mode_clicks_a_plain_button_in_a_window_without_an_owner()
    {
        // A window without an owner is not a dialog (a real dialog has one: see Probe_mode_clicks_no_command_in_a_dialog...).
        var main = _h.BeginWithApp();
        Dialog(main, "Export options", "OptionsForm", ("Text", "Export 12 line items as CSV.", "lblInfo"), ("Button", "Next", "btnNext"), ("Button", "Cancel", "btnCancel"));
        _h.Ok("act", Probe(Harness.T(new { controlType = "Button", automationId = "btnNext" })));
        var op = Assert.Single(_h.Desktop.Performed);
        Assert.Equal("btnNext", op.Element.AutomationId);
    }

    [Fact]
    public void Probe_mode_clicks_a_menu_item()
    {
        var main = _h.BeginWithApp();
        var d = Dialog(main, "Export options", "OptionsForm");
        d.Child("MenuItem", "Export line items...", "");
        _h.Ok("act", Probe(Harness.T(new { controlType = "MenuItem", name = "Export line items..." })));
        Assert.Single(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("type")]
    [InlineData("select")]
    [InlineData("check")]
    [InlineData("uncheck")]
    public void Probe_mode_refuses_everything_but_clicks(string action)
    {
        // A probe select could choose an item named Approve or Post; typing or checking waits for approval too.
        var main = _h.BeginWithApp();
        var d = Dialog(main, "Export options", "OptionsForm", ("Edit", "File name", "txtFile"));
        var combo = new FakeNode("ComboBox", "Action", "cmbAction");
        combo.Child("ListItem", "Approve", "");
        d.Add(combo);
        var target = action == "select" ? Harness.T(new { automationId = "cmbAction" }) : Harness.T(new { automationId = "txtFile" });
        var e = _h.Err("act", Probe(target, action, action is "type" or "select" ? new { mode = "probe", value = "Approve" } : null), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: probe mode allows only click and doubleClick", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    /// <summary>The first input attempt finds the element gone and puts <paramref name="replacement"/> in its place
    /// (same automation id), so the act re-resolves to it.</summary>
    private void SwapOnFirstInput(FakeNode parent, string id, FakeNode replacement)
    {
        var swapped = false;
        _h.Desktop.BeforeInput = _ =>
        {
            if (swapped) return;
            swapped = true;
            var old = (FakeNode)parent.GetChildren().Single(c => c.AutomationId == id);
            old.AutomationId = "gone-" + id;
            parent.Add(replacement);
            throw new ElementGoneException("gone");
        };
    }

    [Fact]
    public void A_re_resolved_element_gets_every_repair_check_write_words()
    {
        var w = _h.BeginWithApp();
        var tabs = new FakeNode("Tab", "Views", "tabViews");
        tabs.Child("TabItem", "Open items", "tabItem1");
        w.Add(tabs);
        SwapOnFirstInput(tabs, "tabItem1", new FakeNode("TabItem", "Approve all", "tabItem1"));
        var e = _h.Err("act", Act(Harness.T(new { automationId = "tabItem1" }), "click", new { mode = "repair", timeoutMs = 5000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target's name or automation id reads like a write (\"approve\" in \"Approve all\"); repair mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_re_resolved_element_gets_every_repair_check_combo_items_and_types()
    {
        var w = _h.BeginWithApp();
        var list = new FakeNode("List", "Results", "lstPick");
        list.Child("ListItem", "Row A", "item1");
        w.Add(list);
        var combo = new FakeNode("ComboBox", "Company code", "cmbCompany");
        var inner = new FakeNode("List", "", "");
        combo.Add(inner);
        w.Add(combo);
        // The element that comes back is a combo box item.
        _h.Desktop.BeforeInput = _ =>
        {
            if (inner.GetChildren().Count > 0) return;
            ((FakeNode)list.GetChildren().Single()).AutomationId = "old";
            inner.Child("ListItem", "2000", "item1");
            throw new ElementGoneException("gone");
        };
        var e = _h.Err("act", Act(Harness.T(new { automationId = "item1" }), "click", new { mode = "repair", timeoutMs = 5000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: repair mode never chooses an item of a combo box: that changes a form value", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_re_resolved_element_gets_every_repair_check_clickable_types()
    {
        var w = _h.BeginWithApp();
        var list = new FakeNode("List", "Results", "lstPick");
        list.Child("ListItem", "Row A", "item1");
        w.Add(list);
        SwapOnFirstInput(list, "item1", new FakeNode("Button", "Row A", "item1"));
        var e = _h.Err("act", Act(Harness.T(new { automationId = "item1" }), "click", new { mode = "repair", timeoutMs = 5000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: repair mode may click only tabs, list items and tree items, not a Button", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_re_resolved_element_gets_every_probe_check()
    {
        var main = _h.BeginWithApp();
        var d = Dialog(main, "Export options", "OptionsForm", ("Button", "Next", "btnNext"));
        SwapOnFirstInput(d, "btnNext", new FakeNode("Button", "Submit", "btnNext"));
        var e = _h.Err("act", Probe(Harness.T(new { automationId = "btnNext" }), "click", new { mode = "probe", timeoutMs = 5000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target's name or automation id reads like a write (\"submit\" in \"Submit\"); probe mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_never_acts_on_a_declared_write_control_or_with_write()
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Probe(Id("btnPost")), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; probe mode never acts on it", e["message"]!.GetValue<string>());
        e = _h.Err("act", Probe(Id("btnInner"), "click", new { mode = "probe", write = true }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: probe mode never sends a write step (write is not allowed with it)", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("key")]
    [InlineData("focus")]
    [InlineData("expand")]
    [InlineData("read")]
    public void Probe_mode_refuses_keys_focus_expand_and_read(string action)
    {
        _h.BeginWithApp();
        var e = _h.Err("act", Probe(Id("txtUser"), action, action == "key" ? new { mode = "probe", value = "Enter" } : null), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: probe mode allows only click and doubleClick", e["message"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("", "btnReject", "reject", "btnReject")]
    [InlineData("Sign out", "btnAccount", "sign out", "Sign out")]
    [InlineData("Discard changes", "btnNext2", "discard changes", "Discard changes")]
    [InlineData("Archive", "", "archive", "Archive")]
    [InlineData("", "cmdRevokeAll", "revoke", "cmdRevokeAll")]
    [InlineData("Verwerfen", "", "verwerfen", "Verwerfen")]
    public void Probe_mode_refuses_what_reads_destructive_by_name_or_id(string name, string id, string word, string text)
    {
        // I1: an icon-only button named only by its id (btnReject) is caught too.
        var main = _h.BeginWithApp();
        Dialog(main, "Export options", "OptionsForm", ("Button", name, id));
        var target = id.Length > 0 ? Harness.T(new { automationId = id }) : Harness.T(new { controlType = "Button", name });
        var e = _h.Err("act", Probe(target), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: the target's name or automation id reads like it deletes, cancels, rejects or signs out (\"{word}\" in \"{text}\"); probe mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Every_word_of_the_browsers_denylist_is_a_destructive_word_of_the_word_file()
    {
        // The desktop path reads language-words.json, not DENYLIST (the browser agent's English list): the file's English
        // destructive list is a superset of it. The engine's test pins this fixture to DENYLIST_ALTERNATIVES.
        var path = Path.Combine(RepoRoot().FullName, "packages", "engine", "test", "fixtures", "denylist-alternatives.json");
        var alternatives = System.Text.Json.JsonSerializer.Deserialize<string[]>(File.ReadAllText(path))!;
        Assert.True(alternatives.Length > 60);
        var en = Rpa.Runner.Core.Policy.LanguageWords.Lists()["en"].Destructive;
        foreach (var word in alternatives)
        {
            Assert.True(Rpa.Runner.Core.Policy.DestructiveWords.Has(word), word);
            // "delete all" is read through "delete"; every other alternative is an entry of the file.
            if (!word.EndsWith(" all", StringComparison.Ordinal)) Assert.Contains(word, en);
        }
        foreach (var ok in new[] { "Next", "Back", "Continue", "Find", "Export line items...", "btnFind", "Payments overview" })
            Assert.False(Rpa.Runner.Core.Policy.DestructiveWords.Has(ok), ok);
    }

    /// <summary>The engine's shared fixtures (packages/engine/test/fixtures/denylist-normalization.json) and source.</summary>
    private static DirectoryInfo RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "engine", "src", "policy", "destructive.ts"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return dir!;
    }

    [Fact]
    public void The_deny_list_normalizes_as_the_engine_does()
    {
        // Parity: the engine's normalizeForDenylist fixtures, run against the runner's DestructiveWords.
        var root = RepoRoot();
        var json = JsonNode.Parse(File.ReadAllText(Path.Combine(root.FullName, "packages", "engine", "test", "fixtures", "denylist-normalization.json")))!;
        foreach (var pair in json["normalized"]!.AsArray())
        {
            var input = pair![0]!.GetValue<string>();
            Assert.Equal(pair[1]!.GetValue<string>(), Rpa.Runner.Core.Policy.DestructiveWords.Normalize(input));
        }
        foreach (var s in json["destructive"]!.AsArray()) Assert.True(Rpa.Runner.Core.Policy.DestructiveWords.Has(s!.GetValue<string>()), s.GetValue<string>());
        foreach (var s in json["discard"]!.AsArray()) Assert.True(Rpa.Runner.Core.Policy.DestructiveWords.Has(s!.GetValue<string>()), s.GetValue<string>());
        foreach (var s in json["notDestructive"]!.AsArray()) Assert.False(Rpa.Runner.Core.Policy.DestructiveWords.Has(s!.GetValue<string>()), s.GetValue<string>());
        // Write words: the recorder's list, folded the same way as the engine's hasWriteWord.
        foreach (var s in json["writeWords"]!["writes"]!.AsArray()) Assert.True(Rpa.Runner.Core.Policy.WriteWords.Has(s!.GetValue<string>()), s.GetValue<string>());
        foreach (var s in json["writeWords"]!["notWrites"]!.AsArray()) Assert.False(Rpa.Runner.Core.Policy.WriteWords.Has(s!.GetValue<string>()), s.GetValue<string>());

        // The homoglyph table and the invisible characters are the engine's, entry for entry.
        var ts = File.ReadAllText(Path.Combine(root.FullName, "packages", "engine", "src", "policy", "fold.ts"));
        var table = System.Text.RegularExpressions.Regex.Match(ts, @"const HOMOGLYPHS: Record<string, string> = \{(.*?)\};", System.Text.RegularExpressions.RegexOptions.Singleline);
        Assert.True(table.Success);
        var entries = System.Text.RegularExpressions.Regex.Matches(table.Groups[1].Value, @"(\S): '(\w)'").ToDictionary(m => m.Groups[1].Value[0], m => m.Groups[2].Value[0]);
        Assert.Equal(entries.OrderBy(e => e.Key), Rpa.Runner.Core.Policy.DestructiveWords.Homoglyphs.OrderBy(e => e.Key));
        // Every code point the engine's INVISIBLE matches (a pinned fixture): the runner agrees on all it knows. One it
        // calls unassigned is newer than .NET's tables, and the runner fails closed on it (LanguageWords).
        var ranges = JsonNode.Parse(File.ReadAllText(Path.Combine(root.FullName, "packages", "engine", "test", "fixtures", "invisible-ranges.json")))!["ranges"]!.AsArray()
            .Select(r => (First: r![0]!.GetValue<int>(), Last: r[1]!.GetValue<int>())).ToList();
        var wrong = new List<string>();
        for (var c = 0; c <= 0x10FFFF; c++)
        {
            if (c is >= 0xD800 and <= 0xDFFF) continue;
            var rune = new System.Text.Rune(c);
            if (System.Text.Rune.GetUnicodeCategory(rune) == System.Globalization.UnicodeCategory.OtherNotAssigned) continue;
            var engine = ranges.Any(r => c >= r.First && c <= r.Last);
            if (engine != Rpa.Runner.Core.Policy.DestructiveWords.IsInvisible(rune)) wrong.Add($"U+{c:X4}");
        }
        Assert.Empty(wrong);
    }

    [Fact]
    public void Probe_mode_refuses_the_v2_confirm_dialogs_continue_button()
    {
        // ERP Demo v2's Confirm export: Continue is the dialog's default button, its id is btnConfirmExport and the
        // dialog's title is "Confirm export". "confirm" is a write word, so the runner does not click it before approval.
        var main = _h.BeginWithApp();
        Dialog(main, "Confirm export", "ConfirmExportForm",
            ("Text", "Export 12 line items to a CSV file?", "lblConfirm"), ("Button", "Continue", "btnConfirmExport"), ("Button", "Cancel", "btnCancelExport"));
        var e = _h.Err("act", Probe(Harness.T(new { automationId = "btnConfirmExport" })), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target's name or automation id reads like a write (\"confirm\" in \"btnConfirmExport\"); probe mode never acts on it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Confirm delete", "Are you sure?", "confirm", "Confirm delete")]
    [InlineData("Export", "Send the report to the vendor?", "send", "Send the report to the vendor?")]
    [InlineData("Export", "Click OK to go on", "ok", "Click OK to go on")]
    [InlineData("Beleg buchen", "Bitte pr\u00fcfen", "buchen", "Beleg buchen")]
    [InlineData("Rechnungen", "Rechnung freigeben?", "freigeben", "Rechnung freigeben?")]
    [InlineData("Facture", "Enregistrer la facture ?", "enregistrer", "Enregistrer la facture ?")]
    [InlineData("Pedido", "\u00bfDesea guardar los cambios?", "guardar", "\u00bfDesea guardar los cambios?")]
    [InlineData("\u4f1d\u7968", "\u4f1d\u7968\u3092\u767b\u9332\u3057\u307e\u3059\u304b\uff1f", "\u767b\u9332", "\u4f1d\u7968\u3092\u767b\u9332\u3057\u307e\u3059\u304b\uff1f")]
    [InlineData("\u53d7\u6ce8\u4e00\u89a7", "\u524a\u9664\u3057\u3066\u3082\u3088\u308d\u3057\u3044\u3067\u3059\u304b\uff1f", "\u524a\u9664", "\u524a\u9664\u3057\u3066\u3082\u3088\u308d\u3057\u3044\u3067\u3059\u304b\uff1f")]
    public void Probe_mode_clicks_nothing_in_a_window_whose_title_or_text_reads_like_a_write(string title, string text, string word, string shown)
    {
        // In English, German, French, Spanish and Japanese; the window is not a dialog, so only its words hold the click back.
        var main = _h.BeginWithApp();
        Dialog(main, title, "AskForm", ("Text", text, "lblAsk"), ("Button", "Continue", "btnNext"));
        var e = _h.Err("act", Probe(Harness.T(new { automationId = "btnNext" })), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: the window's title or text reads like a write (\"{word}\" in \"{shown}\"), so probe mode clicks nothing in it",
            e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_clicks_in_an_ordinary_japanese_window_whose_labels_only_contain_a_write_word()
    {
        // 登録日, 更新日時, 作成者 and the like name fields, not actions: in running text a Japanese word counts only used as
        // an action (the word file's about text), so the window is not held back.
        var main = _h.BeginWithApp();
        Dialog(main, "\u53d7\u6ce8\u4e00\u89a7", "OrderList", ("Text", "\u767b\u9332\u65e5", "lbl1"), ("Text", "\u66f4\u65b0\u65e5\u6642", "lbl2"), ("Text", "\u4f5c\u6210\u8005", "lbl3"), ("Button", "Weiter", "btnNext"));
        _h.Ok("act", Probe(Harness.T(new { automationId = "btnNext" })));
        Assert.Single(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Edit", "Notes", "txtNotes")]
    [InlineData("CheckBox", "Remember me", "chkRemember")]
    public void Probe_mode_clicks_only_buttons_menu_items_links_tabs_and_list_and_tree_items(string type, string name, string id)
    {
        var main = _h.BeginWithApp();
        Dialog(main, "Export options", "OptionsForm", (type, name, id));
        var e = _h.Err("act", Probe(Harness.T(new { automationId = id })), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: probe mode may click only buttons, menu items, links, tabs, list items and tree items, not a {type}", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void Probe_mode_is_capped_per_run()
    {
        var main = _h.BeginWithApp();
        Dialog(main, "Export options", "OptionsForm", ("Button", "Next", "btnNext"));
        for (var i = 0; i < RunnerService.MaxProbesPerRun; i++) _h.Ok("act", Probe(Harness.T(new { automationId = "btnNext" })));
        var e = _h.Err("act", Probe(Harness.T(new { automationId = "btnNext" })), RpcErrors.PolicyRefusedCode);
        Assert.Equal($"policy_refused: a run may make at most {RunnerService.MaxProbesPerRun} probe acts", e["message"]!.GetValue<string>());
    }

    // M4: the hold-back does not depend on the UI's language. The write words stay as an extra signal; what follows reads
    // the structure: no command in a dialog, and, until the policy lists the app's write controls, no command anywhere
    // (a command: a button, link or menu item that neither opens a submenu nor ends in an ellipsis).

    private const string DialogCommandRefusal =
        "policy_refused: the target runs a command in a dialog, whose buttons answer whatever it asks in any language; probe mode clicks there only tabs, list and tree items, and what opens a menu or ends in an ellipsis (...)";

    private const string NoWriteControlsRefusal =
        "policy_refused: the policy lists no write control of ErpDemo.exe, so probe mode clicks only tabs, list and tree items, menu items that open a submenu, and buttons and menu items whose label ends in an ellipsis (...); list the app's write controls in the policy";

    /// <summary>A harness whose policy allows the app at <paramref name="app"/>'s path (keep that harness until the test
    /// ends: it holds the file) and lists the given write controls (none by default).</summary>
    private static Harness WithWriteControls(Harness app, string writeControls = "") => new($$"""
        { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(app.AppPath)}} }], "writeControls": [{{writeControls}}] }
        """);

    /// <summary>Begins a run with the app and puts a window of it in front that is not a dialog (no owner) and whose
    /// title and text have no write word (the main window's Post has one).</summary>
    private static FakeNode BeginWithPlainWindow(Harness h)
    {
        var main = h.BeginWithApp();
        var w = new FakeNode("Window", "Kreditorenbuchhaltung", "BelegForm");
        main.Add(w);
        h.Desktop.Windows.Insert(0, w);
        h.Desktop.Foreground = w;
        return w;
    }

    private static object ProbeId(string id) =>
        new { runId = Harness.RunId, target = Harness.T(new { automationId = id }), action = "click", mode = "probe", timeoutMs = 0 };

    [Theory]
    [InlineData("Beleg buchen?", "Weiter", "btnWeiter")]
    [InlineData("Beleg buchen?", "Ja", "btnJa")]
    [InlineData("Enregistrer la facture ?", "Continuer", "btnSuite")]
    [InlineData("仕訳を転記しますか?", "続行", "button1")]
    [InlineData("Export options", "Next", "btnNext")]
    public void Probe_mode_clicks_no_command_in_a_dialog_in_any_language(string title, string name, string id)
    {
        // ERP Demo v2's Confirm export in other languages: a dialog's buttons answer whatever it asks. The policy lists
        // the app's write controls (btnPost), so only the dialog holds the click back.
        var main = _h.BeginWithApp();
        var d = Dialog(main, title, "AskForm", ("Text", "…", "lblAsk"), ("Button", name, id), ("Button", "Abbrechen", "btnAbbrechen"));
        d.Owner = main;
        var e = _h.Err("act", Probe(Id(id)), RpcErrors.PolicyRefusedCode);
        Assert.Equal(DialogCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Ja", "6")]
    [InlineData("Oui", "6")]
    [InlineData("Wiederholen", "4")]
    [InlineData("确定", "1")]
    public void Probe_mode_clicks_no_command_in_a_win32_dialog_in_any_language(string name, string id)
    {
        // A message box (class #32770), found without its owner.
        var main = _h.BeginWithApp();
        var d = Dialog(main, "Buchhaltung", "", ("Text", "Beleg 4711 jetzt buchen?", "65535"), ("Button", name, id));
        d.ClassName = "#32770";
        var e = _h.Err("act", Probe(Id(id)), RpcErrors.PolicyRefusedCode);
        Assert.Equal(DialogCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_finds_a_dialog_nested_under_the_window_it_was_asked_for()
    {
        // UI Automation nests an owned window under its owner: a target looked up in the main window can be a dialog's button.
        var main = _h.BeginWithApp();
        var d = Dialog(main, "Beleg buchen?", "AskForm", ("Button", "Ja", "btnJa"));
        d.Owner = main;
        _h.Desktop.Windows.Remove(d);
        _h.Desktop.Foreground = main;
        var e = _h.Err("act", Probe(Harness.T(new { automationId = "btnJa" })), RpcErrors.PolicyRefusedCode);
        Assert.Equal(DialogCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("TabItem", "Positionen", "tabPositionen", false)]
    [InlineData("ListItem", "Zeile 1", "row1", false)]
    [InlineData("Button", "Durchsuchen...", "btnDurchsuchen", false)]
    [InlineData("Button", "Optionen", "btnOptionen", true)]
    public void Probe_mode_in_a_dialog_still_clicks_what_selects_or_opens_something(string type, string name, string id, bool expandable)
    {
        var main = _h.BeginWithApp();
        // A neutral title: "Beleg buchen?" reads as a write (buchen), and probe mode clicks nothing in such a window.
        var d = Dialog(main, "Beleg pr\u00fcfen?", "AskForm");
        d.Owner = main;
        d.Child(type, name, id, n => n.Expandable = expandable);
        _h.Ok("act", Probe(Id(id)));
        Assert.Single(_h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_clicks_a_leaf_item_of_a_popup_menu_which_is_not_a_dialog()
    {
        // A drop-down menu is a top-level window its owner holds, but a Menu, not a Window.
        var main = _h.BeginWithApp();
        var menu = new FakeNode("Menu", "Stammdaten", "", main.ProcessId) { Owner = main, ClassName = "#32768" };
        menu.Child("MenuItem", "Kunden", "mnuKunden");
        _h.Desktop.Windows.Insert(0, menu);
        _h.Desktop.Foreground = menu;
        _h.Ok("act", Probe(Id("mnuKunden")));
        Assert.Single(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Button", "Buchen", "btnBuchen")]
    [InlineData("Button", "Speichern", "button3")]
    [InlineData("Button", "Enregistrer", "btnEnregistrer")]
    [InlineData("Button", "Process", "btnProcess")]
    [InlineData("Button", "Finalize", "btnFinalize")]
    [InlineData("SplitButton", "Verarbeiten", "splVerarbeiten")]
    [InlineData("Hyperlink", "Freigeben", "lnkFreigeben")]
    [InlineData("MenuItem", "Drucken", "mnuDrucken")]
    [InlineData("MenuItem", "Valider", "mnuValider")]
    public void Probe_mode_without_the_apps_write_controls_clicks_no_command_in_any_language(string type, string name, string id)
    {
        // A fresh install lists no write control of the app: a control that runs a command may write, whatever it is called.
        using var app = new Harness();
        using var h = WithWriteControls(app);
        BeginWithPlainWindow(h).Child(type, name, id);
        var e = h.Err("act", ProbeId(id), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NoWriteControlsRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);
    }

    [Fact]
    public void Write_controls_of_another_app_do_not_count()
    {
        using var app = new Harness();
        using var h = WithWriteControls(app, """{ "exe": "Other.exe", "automationId": "btnPost" }""");
        BeginWithPlainWindow(h).Child("Button", "Buchen", "btnBuchen");
        var e = h.Err("act", ProbeId("btnBuchen"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NoWriteControlsRefusal, e["message"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("MenuItem", "Berichte", "mnuBerichte", true)]
    [InlineData("MenuItem", "Exportieren…", "mnuExport", false)]
    [InlineData("MenuItem", "Exporter...\tCtrl+E", "mnuExporter", false)]
    [InlineData("Button", "Durchsuchen...", "btnDurchsuchen", false)]
    [InlineData("Button", "Optionen", "btnOptionen", true)]
    [InlineData("TabItem", "Übersicht", "tabUebersicht", false)]
    [InlineData("ListItem", "Zeile 1", "row1", false)]
    [InlineData("TreeItem", "Kreditoren", "nodeKreditoren", false)]
    public void Probe_mode_without_the_apps_write_controls_still_clicks_what_opens_a_menu_a_dialog_or_a_view(string type, string name, string id, bool expandable)
    {
        using var app = new Harness();
        using var h = WithWriteControls(app);
        BeginWithPlainWindow(h).Child(type, name, id, n => n.Expandable = expandable);
        h.Ok("act", ProbeId(id));
        Assert.Single(h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_with_the_apps_write_controls_clicks_a_plain_button_in_a_window_that_is_not_a_dialog()
    {
        // ERP Demo v2's Find in the main window: the policy lists btnPost of the app, so the repair's retargeted search
        // runs before approval.
        var w = BeginWithPlainWindow(_h);
        w.Child("Button", "Suchen", "btnSuchen");
        _h.Ok("act", Probe(Id("btnSuchen")));
        Assert.Single(_h.Desktop.Performed);
    }

    // Issue 123: a command whose name has no letter (an icon-only toolbar button: a trash can, a send arrow) has no words
    // to read, so once the policy lists one write control of the app, probe mode would click it before approval.

    private const string NamelessCommandRefusal =
        "policy_refused: the target runs a command and its name has no letter, so probe mode never acts on it; list it under writeControls if it writes, or give the repair an approved step that clicks it";

    [Theory]
    [InlineData("Button", "", "1001")]
    [InlineData("Button", "\U0001F5D1", "1002")]
    [InlineData("Button", " → ", "1003")]
    [InlineData("Button", "+\tCtrl+N", "1004")]
    [InlineData("SplitButton", "", "1005")]
    [InlineData("Hyperlink", "42", "1006")]
    [InlineData("MenuItem", "✕", "1007")]
    public void Probe_mode_with_the_apps_write_controls_refuses_a_command_whose_name_has_no_letter(string type, string name, string id)
    {
        // The policy lists btnPost of the app, so neither the no-write-control rule nor any word holds the click back.
        BeginWithPlainWindow(_h).Child(type, name, id);
        var e = _h.Err("act", Probe(Id(id)), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NamelessCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Probe_mode_does_not_take_an_automation_id_with_letters_for_a_name()
    {
        // A developer's id (toolStripButton7, button1) says nothing of what the button does; only its name is read here.
        // An id with a write or destructive word (btnReject) is still refused by that word first.
        BeginWithPlainWindow(_h).Child("Button", "", "toolStripButton7");
        var e = _h.Err("act", Probe(Id("toolStripButton7")), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NamelessCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_nameless_command_listed_as_a_write_control_keeps_the_declared_write_control_refusal()
    {
        using var app = new Harness();
        using var h = WithWriteControls(app, """{ "exe": "ErpDemo.exe", "automationId": "1001" }""");
        BeginWithPlainWindow(h).Child("Button", "", "1001");
        var e = h.Err("act", ProbeId("1001"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; probe mode never acts on it", e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);
    }

    [Fact]
    public void A_nameless_command_while_the_policy_lists_no_write_control_keeps_that_refusal()
    {
        // The engine reads that refusal's words (NO_WRITE_CONTROL_REFUSAL): it comes first.
        using var app = new Harness();
        using var h = WithWriteControls(app);
        BeginWithPlainWindow(h).Child("Button", "", "1001");
        var e = h.Err("act", ProbeId("1001"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NoWriteControlsRefusal, e["message"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("Button", "検索", "btnKensaku", false)]
    [InlineData("Button", "Поиск", "btnPoisk", false)]
    [InlineData("Button", "\U0001F50D Find", "btnFind2", false)]
    [InlineData("Button", "\U00020BB7", "btnKanji", false)]
    [InlineData("Button", "...", "btnBrowse", false)]
    [InlineData("Button", "", "btnMore", true)]
    [InlineData("MenuItem", "", "mnuMore", true)]
    [InlineData("TabItem", "", "1101", false)]
    [InlineData("ListItem", "", "1102", false)]
    [InlineData("TreeItem", "▶", "1103", false)]
    public void Probe_mode_with_the_apps_write_controls_clicks_a_named_command_and_what_selects_or_opens_without_a_name(string type, string name, string id, bool expandable)
    {
        // A letter of any script names a command (a letter outside the Basic Multilingual Plane too). A control that
        // selects (tab, list and tree item) or opens something (a drop-down, a submenu, a label ending in an ellipsis)
        // runs no command, so its name is not read here.
        BeginWithPlainWindow(_h).Child(type, name, id, n => n.Expandable = expandable);
        _h.Ok("act", Probe(Id(id)));
        Assert.Single(_h.Desktop.Performed);
    }

    [Fact]
    public void A_re_resolved_element_gets_the_structural_probe_checks()
    {
        var main = _h.BeginWithApp();
        var d = Dialog(main, "R\u00fcckfrage", "AskForm", ("Button", "Optionen", "btnWeiter"));
        d.Owner = main;
        ((FakeNode)d.GetChildren().Single()).Expandable = true;
        SwapOnFirstInput(d, "btnWeiter", new FakeNode("Button", "Weiter", "btnWeiter"));
        var e = _h.Err("act", Probe(Id("btnWeiter"), "click", new { mode = "probe", timeoutMs = 5000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal(DialogCommandRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public async Task Run_end_may_reserve_the_runner_for_the_next_run_id()
    {
        using var h = new Harness(realTime: false);
        h.Begin();
        h.Err("run.end", new { runId = Harness.RunId, reserveFor = "proof-1" }, RpcErrors.InvalidParams);
        h.Err("run.end", new { runId = Harness.RunId, reserveFor = "proof-1", reserveMs = 30001 }, RpcErrors.InvalidParams);
        h.Ok("run.end", new { runId = Harness.RunId, reserveFor = "proof-1", reserveMs = 20000 });
        await h.Runs.WaitForCleanupAsync().WaitAsync(TimeSpan.FromSeconds(10));
        h.Err("run.begin", new { runId = "someone-else", leaseMs = 30000 }, RpcErrors.RunnerBusyCode);
        h.Ok("run.begin", new { runId = "proof-1", leaseMs = 30000 });
        h.Ok("run.end", new { runId = "proof-1" });
        await h.Runs.WaitForCleanupAsync().WaitAsync(TimeSpan.FromSeconds(10));
        h.Ok("run.begin", new { runId = "someone-else", leaseMs = 30000 });
    }

    [Fact]
    public async Task A_reservation_runs_out()
    {
        using var h = new Harness(realTime: false);
        h.Begin();
        h.Ok("run.end", new { runId = Harness.RunId, reserveFor = "proof-1", reserveMs = 5000 });
        await h.Runs.WaitForCleanupAsync().WaitAsync(TimeSpan.FromSeconds(10));
        h.Err("run.begin", new { runId = "someone-else", leaseMs = 30000 }, RpcErrors.RunnerBusyCode);
        h.Time!.Advance(TimeSpan.FromSeconds(6));
        h.Ok("run.begin", new { runId = "someone-else", leaseMs = 30000 });
    }

    [Fact]
    public void Repair_mode_Escape_is_refused_when_its_window_cannot_be_read()
    {
        var main = _h.BeginWithApp();
        // The foreground dialog as the Windows driver returns a window UI Automation could not wrap (HwndNode): its
        // contents cannot be searched, so it may hold a write control that Escape presses.
        var dialog = new FakeNode("Window", "Confirm export", "ConfirmExportForm") { Unreadable = true };
        dialog.Child("Button", "Continue", "btnConfirmExport");
        main.Add(dialog);
        _h.Desktop.Windows.Insert(0, dialog);
        _h.Desktop.Foreground = dialog;
        _h.Desktop.Focused = dialog.Find("btnConfirmExport");
        var e = _h.Err("act", RepairEscape, RpcErrors.PolicyRefusedCode);
        Assert.Contains("allowed only while a menu is open", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Theory]
    [InlineData("Enter", false)]
    [InlineData("Tab", false)]
    [InlineData("Down", false)]
    [InlineData("Shift+Escape", false)]
    [InlineData("Escape", true)]
    public void Repair_mode_refuses_other_keys(string key, bool withTarget)
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Focused = w.Find("txtUser");
        object p = withTarget
            ? Act(Id("txtUser"), "key", new { value = key, mode = "repair" })
            : new { runId = Harness.RunId, action = "key", value = key, mode = "repair", timeoutMs = 0 };
        var e = _h.Err("act", p, RpcErrors.PolicyRefusedCode);
        // The wire message is "<error name>: <reason>".
        Assert.StartsWith("policy_refused: repair mode allows only", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Repair_mode_refuses_gated_Escape()
    {
        using var probe = new Harness();
        using var h = new Harness($$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(probe.AppPath)}} }], "gatedKeys": ["Escape"] }
            """);
        var w = h.BeginWithApp();
        h.Desktop.Focused = w.Find("txtUser");
        var e = h.Err("act", new { runId = Harness.RunId, action = "key", value = "Escape", mode = "repair", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the gated key Escape is never allowed in repair mode", e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);
    }

    [Fact]
    public void Windows_lists_run_windows_foreground_first()
    {
        var main = _h.BeginWithApp();
        main.ClassName = "WindowsForms10.Window.8.app";
        var dialog = new FakeNode("Window", "Confirm export", "ConfirmForm", main.ProcessId) { ClassName = "WindowsForms10.Window.8.app.dlg" };
        _h.Desktop.Windows.Insert(0, dialog);
        _h.Desktop.Foreground = dialog;
        var list = _h.Ok("windows", new { runId = Harness.RunId })["windows"]!.AsArray();
        Assert.Equal(2, list.Count);
        Assert.Equal("Confirm export", list[0]!["title"]!.GetValue<string>());
        Assert.Equal("ErpDemo.exe", list[0]!["exe"]!.GetValue<string>());
        Assert.Equal("ConfirmForm", list[0]!["automationId"]!.GetValue<string>());
        Assert.Equal("WindowsForms10.Window.8.app.dlg", list[0]!["className"]!.GetValue<string>());
        Assert.True(list[0]!["foreground"]!.GetValue<bool>());
        Assert.Equal("ERP Demo - Line items", list[1]!["title"]!.GetValue<string>());
        Assert.Equal("MainForm", list[1]!["automationId"]!.GetValue<string>());
        Assert.False(list[1]!["foreground"]!.GetValue<bool>());
        // The foreground window comes first even when it is not front-most; the rest stay in z-order.
        _h.Desktop.Foreground = main;
        list = _h.Ok("windows", new { runId = Harness.RunId })["windows"]!.AsArray();
        Assert.Equal(["ERP Demo - Line items", "Confirm export"], list.Select(n => n!["title"]!.GetValue<string>()));
        Assert.Equal([true, false], list.Select(n => n!["foreground"]!.GetValue<bool>()));
        // At most 20.
        for (var i = 0; i < 25; i++) _h.Desktop.Windows.Add(new FakeNode("Window", $"Extra {i}", "", main.ProcessId));
        Assert.Equal(20, _h.Ok("windows", new { runId = Harness.RunId })["windows"]!.AsArray().Count);
    }

    [Fact]
    public void Windows_never_lists_other_processes()
    {
        _h.BeginWithApp();
        _h.Processes.Names[777] = "notepad.exe";
        var foreign = new FakeNode("Window", "Untitled - Notepad", "", 777);
        _h.Desktop.Windows.Insert(0, foreign);
        _h.Desktop.Foreground = foreign;
        var list = _h.Ok("windows", new { runId = Harness.RunId })["windows"]!.AsArray();
        var only = Assert.Single(list);
        Assert.Equal("ERP Demo - Line items", only!["title"]!.GetValue<string>());
        Assert.False(only["foreground"]!.GetValue<bool>());
        Assert.DoesNotContain("Notepad", list.ToJsonString());
    }

    [Fact]
    public void Windows_needs_active_run()
    {
        _h.BeginWithApp();
        var e = _h.Err("windows", new { runId = "other" }, RpcErrors.NoRunCode);
        Assert.Equal("no_run", e["data"]!["name"]!.GetValue<string>());
        _h.Desktop.Session = new SessionState(true, true, true);
        _h.Err("windows", new { runId = Harness.RunId }, RpcErrors.DesktopUnavailableCode);
    }

    [Fact]
    public void Type_composes_segments_and_never_interprets_text()
    {
        _h.BeginWithApp();
        var segments = new object[] { new { exportDir = true }, new { text = "\\{{$exportDir}}.csv" } };
        _h.Ok("act", Act(Id("txtUser"), "type", new { segments }));
        Assert.Equal(_h.ExportDir + "\\{{$exportDir}}.csv", _h.Desktop.Performed[^1].Text);
        _h.Ok("act", Act(Id("txtUser"), "type", new { value = "{{$exportDir}}" }));
        Assert.Equal("{{$exportDir}}", _h.Desktop.Performed[^1].Text);
    }

    [Theory]
    [InlineData("""{ "action": "type" }""")]
    [InlineData("""{ "action": "type", "value": "a", "segments": [] }""")]
    [InlineData("""{ "action": "type", "segments": [{ "text": "a", "exportDir": true }] }""")]
    [InlineData("""{ "action": "type", "segments": [{ "exportDir": false }] }""")]
    [InlineData("""{ "action": "type", "segments": [{ "path": "x" }] }""")]
    [InlineData("""{ "action": "click", "value": "x" }""")]
    [InlineData("""{ "action": "click", "segments": [] }""")]
    [InlineData("""{ "action": "select" }""")]
    [InlineData("""{ "action": "key" }""")]
    [InlineData("""{ "action": "key", "value": "Ctrl+Banana" }""")]
    [InlineData("""{ "action": "fly" }""")]
    [InlineData("""{ "action": "click", "mode": "explore" }""")]
    [InlineData("""{ "action": "click", "write": "yes" }""")]
    public void Invalid_act_params_are_invalid_params(string json)
    {
        _h.BeginWithApp();
        var o = JsonNode.Parse(json)!.AsObject();
        o["runId"] = Harness.RunId;
        o["target"] = JsonNode.Parse("""{ "path": [{ "automationId": "txtUser" }] }""");
        o["timeoutMs"] = 0;
        _h.Err("act", o, RpcErrors.InvalidParams);
    }

    [Fact]
    public void Typed_values_never_appear_in_errors()
    {
        _h.BeginWithApp();
        const string typed = "typed-value-7f3a";
        var errors = new List<string>
        {
            _h.Err("act", Act(Id("btnPost"), "type", new { value = typed }), RpcErrors.PolicyRefusedCode).ToJsonString(),
            _h.Err("act", Act(Id("missing"), "type", new { value = typed }), RpcErrors.NotFoundCode).ToJsonString(),
            _h.Err("act", Act(Harness.T(new { controlType = "Button" }), "type", new { segments = new object[] { new { text = typed } } }), RpcErrors.NotUniqueCode).ToJsonString(),
        };
        _h.Desktop.OnPerform = _ => throw new RetryableActionException("the element stayed disabled");
        errors.Add(_h.Err("act", Act(Id("txtUser"), "type", new { value = typed }), RpcErrors.TimeoutCode).ToJsonString());
        _h.Desktop.OnPerform = _ => throw new InvalidOperationException(typed);
        errors.Add(_h.Err("act", Act(Id("txtUser"), "type", new { value = typed }), RpcErrors.InternalError).ToJsonString());
        foreach (var e in errors) Assert.DoesNotContain(typed, e);
    }

    [Fact]
    public void Reading_a_password_or_credential_field_is_refused()
    {
        _h.BeginWithApp();
        _h.Err("act", Act(Id("txtPassword"), "read"), RpcErrors.PolicyRefusedCode);
        _h.Err("act", Act(Id("txtApiKey"), "read"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("clerk", _h.Ok("act", Act(Id("txtUser"), "read"))["text"]!.GetValue<string>());
    }

    [Fact]
    public void A_retryable_failure_becomes_timeout_after_the_timeout()
    {
        _h.BeginWithApp();
        var calls = 0;
        _h.Desktop.OnPerform = _ =>
        {
            if (++calls < 3) throw RetryableActionException.Disabled();
            return null;
        };
        _h.Ok("act", Act(Id("btnSignIn"), "click", new { timeoutMs = 3000 }));
        Assert.Equal(3, calls);
    }

    [Fact]
    public void An_os_surface_in_the_foreground_is_ignored_and_the_run_window_brought_back()
    {
        var w = _h.BeginWithApp();
        _h.Processes.Names[4242] = "ShellExperienceHost.exe";
        _h.Desktop.Foreground = new FakeNode("Window", "New notification", "", 4242);
        _h.Ok("act", Act(Id("btnSignIn"), "click"));
        Assert.Same(w, _h.Desktop.Foreground);
    }

    [Fact]
    public void Another_app_that_keeps_the_foreground_is_refused()
    {
        _h.BeginWithApp();
        _h.Processes.Names[4343] = "mstsc.exe";
        _h.Desktop.Foreground = new FakeNode("Window", "Remote Desktop", "", 4343);
        _h.Desktop.CanBringToFront = false;
        var e = _h.Err("act", Act(Id("btnSignIn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Contains("mstsc.exe", e["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
        _h.Desktop.CanBringToFront = true;
        _h.Ok("act", Act(Id("btnSignIn"), "click"));
    }

    [Fact]
    public void Snapshot_hides_password_and_credential_values_and_prunes()
    {
        var w = _h.BeginWithApp();
        w.Find("Row B").IsOffscreen = true;
        var r = _h.Ok("snapshot", new { runId = Harness.RunId });
        Assert.Equal("ERP Demo - Line items", r["window"]!["title"]!.GetValue<string>());
        Assert.Equal("ErpDemo.exe", r["window"]!["exe"]!.GetValue<string>());
        var nodes = r["nodes"]!.AsArray().Select(n => n!.AsObject()).ToList();
        var text = r.ToJsonString();
        Assert.DoesNotContain("should-never-leave", text);
        Assert.DoesNotContain("also-hidden", text);
        var pwd = nodes.Single(n => n["automationId"]!.GetValue<string>() == "txtPassword");
        Assert.True(pwd["valueHidden"]!.GetValue<bool>());
        Assert.Null(pwd["value"]);
        var user = nodes.Single(n => n["automationId"]!.GetValue<string>() == "txtUser");
        Assert.Equal("clerk", user["value"]!.GetValue<string>());
        Assert.Null(user["valueHidden"]);
        // The unnamed Pane is flattened: its button sits at depth 1, directly under the window.
        Assert.DoesNotContain(nodes, n => n["controlType"]!.GetValue<string>() == "Pane");
        Assert.Equal(1, nodes.Single(n => n["automationId"]!.GetValue<string>() == "btnInner")["depth"]!.GetValue<int>());
        Assert.DoesNotContain(nodes, n => n["name"]!.GetValue<string>() == "Row B");
        Assert.Equal(nodes.Count, nodes.Select(n => n["ref"]!.GetValue<string>()).Distinct().Count());
        foreach (var n in nodes)
            foreach (var key in new[] { "ref", "depth", "controlType", "name", "automationId", "className", "enabled" })
                Assert.NotNull(n[key]);
    }

    [Fact]
    public void Snapshot_respects_max_nodes_and_max_depth()
    {
        _h.BeginWithApp();
        var r = _h.Ok("snapshot", new { runId = Harness.RunId, maxNodes = 3 });
        Assert.Equal(3, r["nodes"]!.AsArray().Count);
        Assert.True(r["truncated"]!.GetValue<bool>());
        var shallow = _h.Ok("snapshot", new { runId = Harness.RunId, maxDepth = 1 });
        Assert.All(shallow["nodes"]!.AsArray(), n => Assert.True(n!["depth"]!.GetValue<int>() <= 1));
        Assert.DoesNotContain(shallow["nodes"]!.AsArray(), n => n!["name"]!.GetValue<string>() == "Row A");
    }

    [Fact]
    public void Snapshot_of_a_window_selector_that_matches_no_window_is_not_found()
    {
        _h.BeginWithApp();
        _h.Err("snapshot", new { runId = Harness.RunId, window = new { title = "Nope" } }, RpcErrors.NotFoundCode);
    }

    // The methods the runner answers, pinned: a new method, a picture or capture method above all, changes this list on
    // purpose. The only picture of the app the runner sends is look's, masked.
    private static readonly string[] AnsweredMethods =
    [
        "hello", "run.begin", "run.heartbeat", "run.end", "app.launch", "snapshot", "isVisible", "resolve", "act", "windows",
        "file.retrieve", "look", "clipboard.read", "table.read",
    ];

    [Fact]
    public void The_runner_answers_exactly_the_pinned_methods()
    {
        Assert.Equal(AnsweredMethods, RunnerService.Methods);
        foreach (var m in AnsweredMethods)
        {
            var r = _h.Send(m, new { runId = "nope" });
            Assert.NotEqual(RpcErrors.MethodNotFound, r["error"]?["code"]?.GetValue<int>());
        }
    }

    [Theory]
    [InlineData("screenshot")]
    [InlineData("capture")]
    [InlineData("picture")]
    [InlineData("Look")]
    [InlineData("LOOK")]
    [InlineData("look ")]
    public void A_method_outside_the_list_is_method_not_found_even_during_a_run(string method)
    {
        _h.BeginWithApp();
        var e = _h.Err(method, new { runId = Harness.RunId, labelStart = 0 }, RpcErrors.MethodNotFound);
        Assert.Equal("method_not_found", e["data"]!["name"]!.GetValue<string>());
        Assert.Equal(0, _h.Desktop.CaptureCount);
    }

    [Fact]
    public void File_retrieve_returns_the_file_from_the_export_dir()
    {
        _h.Begin();
        File.WriteAllText(Path.Combine(_h.ExportDir!, "line-items.csv"), "a,b\n1,2\n");
        var r = _h.Ok("file.retrieve", new { runId = Harness.RunId, pattern = "^line-items\\.csv$", timeoutMs = 2000, maxBytes = 1000 });
        Assert.Equal("line-items.csv", r["name"]!.GetValue<string>());
        Assert.Equal(8, r["size"]!.GetValue<long>());
        Assert.Equal("a,b\n1,2\n", System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(r["base64"]!.GetValue<string>())));
    }

    [Fact]
    public void File_retrieve_reports_a_missing_file_and_never_names_the_typed_file()
    {
        _h.Begin();
        var e = _h.Err("file.retrieve", new { runId = Harness.RunId, pattern = "\\.csv$", timeoutMs = 300, maxBytes = 1000 }, RpcErrors.ExpectedFileMissingCode);
        Assert.Equal("expected_file_missing", e["data"]!["name"]!.GetValue<string>());
        File.WriteAllText(Path.Combine(_h.ExportDir!, "secret-name.csv"), new string('x', 2000));
        var big = _h.Err("file.retrieve", new { runId = Harness.RunId, pattern = "\\.csv$", timeoutMs = 2000, maxBytes = 1000000 }, RpcErrors.PolicyRefusedCode);
        Assert.DoesNotContain("secret-name", big.ToJsonString());
        Assert.Contains("1024", big["message"]!.GetValue<string>()); // the policy's limit wins over the caller's
    }

    [Fact]
    public void File_retrieve_ignores_subdirectories_and_invalid_patterns_are_invalid_params()
    {
        _h.Begin();
        var sub = Directory.CreateDirectory(Path.Combine(_h.ExportDir!, "sub")).FullName;
        File.WriteAllText(Path.Combine(sub, "deep.csv"), "x");
        _h.Err("file.retrieve", new { runId = Harness.RunId, pattern = "deep", timeoutMs = 300, maxBytes = 100 }, RpcErrors.ExpectedFileMissingCode);
        _h.Err("file.retrieve", new { runId = Harness.RunId, pattern = "(", timeoutMs = 300, maxBytes = 100 }, RpcErrors.InvalidParams);
    }

    [Fact]
    public async Task Json_rpc_framing_errors()
    {
        Assert.Contains("-32700", (await _h.Dispatcher.HandleAsync("{nope", default)));
        Assert.Contains("-32600", (await _h.Dispatcher.HandleAsync("[]", default)));
        Assert.Contains("-32600", (await _h.Dispatcher.HandleAsync("""{"id":1,"method":"hello"}""", default)));
        Assert.Contains("-32601", (await _h.Dispatcher.HandleAsync("""{"jsonrpc":"2.0","id":1,"method":"nope"}""", default)));
        Assert.Contains("\"id\":\"abc\"", (await _h.Dispatcher.HandleAsync("""{"jsonrpc":"2.0","id":"abc","method":"hello"}""", default)));
        Assert.Null((await _h.Dispatcher.HandleAsync("""{"jsonrpc":"2.0","method":"hello"}""", default)));
    }

    // Helper processes (policy helperProcesses): a WebView2 app's UI lives in msedgewebview2.exe children of the app.

    /// <summary>The run's main window with a web view pane hosted by another process, holding a "Copy (ops.bot)" button.</summary>
    private static (FakeNode Window, FakeNode Copy) WithWebView(Harness h, int helperPid)
    {
        var w = h.BeginWithApp();
        var view = new FakeNode("Pane", "Authenticator", "", helperPid);
        var copy = new FakeNode("Button", "Copy (ops.bot)", "", helperPid);
        view.Add(copy);
        w.Add(view);
        return (w, copy);
    }

    private static object CopyButton() => Harness.T(new { controlType = "Button", name = "Copy (ops.bot)" });

    [Fact]
    public void A_helper_process_counts_as_the_runs_only_when_it_descends_from_a_process_the_run_launched()
    {
        using var h = new Harness(helpers: true);
        var (_, copy) = WithWebView(h, 2000);
        var app = h.Processes.Names.Keys.Single(k => k != 2000);
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = h.HelperPath();
        h.Processes.Parents[2000] = app;

        // A descendant on the pattern's path: its elements resolve, and input may land on them.
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });
        h.Desktop.InputReceiver = copy;
        h.Ok("act", Act(CopyButton(), "click"));

        // Another version folder matches the one star segment too.
        h.Processes.Paths[2000] = h.HelperPath("157.0.1.2");
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });

        // The same executable started by something else (not a descendant): never the run's.
        h.Processes.Parents[2000] = 3000;
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
        var e = h.Err("act", Act(CopyButton(), "click"), RpcErrors.NotFoundCode);
        Assert.Contains("Copy (ops.bot)", e["message"]!.GetValue<string>());

        // A descendant from a path outside the pattern: never the run's.
        h.Processes.Parents[2000] = app;
        h.Processes.Paths[2000] = Path.Combine(h.Root, "EdgeWebView", "Application", "156.0", "sub", "msedgewebview2.exe");
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
        h.Processes.Paths[2000] = Path.Combine(h.Root, "Downloads", "156.0", "msedgewebview2.exe");
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
    }

    [Fact]
    public void A_launched_process_id_counts_only_while_it_belongs_to_the_process_the_run_launched()
    {
        using var h = new Harness(helpers: true);
        WithWebView(h, 2000);
        var app = h.Processes.Names.Keys.Single(k => k != 2000);
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = h.HelperPath();
        h.Processes.Parents[2000] = app;
        var main = new { window = new { title = "ERP Demo - Line items" }, path = new object[] { new { automationId = "btnSignIn" } } };
        h.Ok("resolve", new { runId = Harness.RunId, target = main, timeoutMs = 0 });
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });

        // The app ended and another process got its id: neither that process's window (even one of the same pinned
        // executable) nor a helper under it is the run's.
        h.Processes.Reused.Add(app);
        var e = h.Err("resolve", new { runId = Harness.RunId, target = main, timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("that this run did not start", e["message"]!.GetValue<string>());
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
    }

    [Fact]
    public void A_helper_program_someone_other_than_an_administrator_can_change_is_not_the_runs()
    {
        using var h = new Harness(helpers: true, fileLog: true);
        WithWebView(h, 2000);
        var app = h.Processes.Names.Keys.Single(k => k != 2000);
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = h.HelperPath();
        h.Processes.Parents[2000] = app;
        var version = Path.GetDirectoryName(h.HelperPath())!;

        // Someone other than an administrator can add files to its folder, or change the program: never the run's,
        // and the log says why (once). A refusal is not kept: each resolve asks again.
        h.Paths.NonAdmin[version] = "BUILTIN\\Users can create files or folders in the version folder";
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
        var asked = h.Paths.AskedNonAdmin.Count;
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
        Assert.True(h.Paths.AskedNonAdmin.Count > asked, "a refused place is checked again");
        var log = h.LogText();
        Assert.Contains("BUILTIN\\Users can create files or folders in the version folder", log);
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(log, "is not counted as the run's"));
        h.Paths.NonAdmin.Clear();
        h.Paths.NonAdmin[h.HelperPath()] = "BOT\\bot can change or replace the program";
        h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);

        // Administrators only: the run's. Its version folder and the program itself are what is asked about.
        h.Paths.NonAdmin.Clear();
        h.Paths.AskedNonAdmin.Clear();
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });
        Assert.Contains(version, h.Paths.AskedNonAdmin);
        Assert.Contains(h.HelperPath(), h.Paths.AskedNonAdmin);

        // A pass is kept for the rest of the run, by program path (only an administrator can change such a place):
        // the same program is not asked about again, a program at another path is.
        h.Paths.AskedNonAdmin.Clear();
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });
        Assert.Empty(h.Paths.AskedNonAdmin);
        h.Processes.Paths[2000] = h.HelperPath("157.0.1.2");
        h.Ok("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 });
        Assert.Contains(h.HelperPath("157.0.1.2"), h.Paths.AskedNonAdmin);
    }

    [Fact]
    public void Without_helper_processes_in_the_policy_a_web_view_child_is_another_application()
    {
        var (_, copy) = WithWebView(_h, 2000);
        var app = _h.Processes.Names.Keys.Single(k => k != 2000);
        _h.Processes.Names[2000] = "msedgewebview2.exe";
        _h.Processes.Paths[2000] = _h.HelperPath();
        _h.Processes.Parents[2000] = app;
        _h.Err("resolve", new { runId = Harness.RunId, target = CopyButton(), timeoutMs = 0 }, RpcErrors.NotFoundCode);
        // Input that would land on it (a click on the run's own control that the web view covers) is refused.
        _h.Desktop.InputReceiver = copy;
        var e = _h.Err("act", Act(Id("btnSignIn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Contains("another application", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void A_helper_window_of_the_run_is_listed_and_one_of_another_process_is_not()
    {
        using var h = new Harness(helpers: true);
        h.BeginWithApp();
        var app = h.Processes.Names.Keys.Single();
        foreach (var (pid, parent) in new[] { (2000, app), (2001, 9999) })
        {
            h.Processes.Names[pid] = "msedgewebview2.exe";
            h.Processes.Paths[pid] = h.HelperPath();
            h.Processes.Parents[pid] = parent;
            h.Desktop.Windows.Add(new FakeNode("Window", $"web view {pid}", "", pid));
        }
        var titles = h.Ok("windows", new { runId = Harness.RunId })["windows"]!.AsArray().Select(w => w!["title"]!.GetValue<string>()).ToList();
        Assert.Contains("web view 2000", titles);
        Assert.DoesNotContain("web view 2001", titles);
    }

    // Write controls inside a web view: the page's elements belong to the helper process (msedgewebview2.exe), the window
    // to the app. A write control listed under the app's exe (as the recorder proposes it), or under the helper's, holds.

    private const string WebViewWritesNeedWrite = "policy_refused: the target is a declared write control and needs write: true";

    /// <summary>A harness whose policy allows the app and the web view helper at <paramref name="files"/>' paths (keep
    /// that harness until the test ends: it holds the file) and lists the given write controls.</summary>
    private static Harness WebViewHarness(Harness files, string writeControls) => new($$"""
        { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(files.AppPath)}} }],
          "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{System.Text.Json.JsonSerializer.Serialize(files.HelperPattern)}} }],
          "writeControls": [{{writeControls}}] }
        """);

    private static string SaveControl(string exe) => $$"""{ "exe": "{{exe}}", "automationId": "btnSave" }""";

    /// <summary>Begins a run with the app, and puts in front a window with a web view: a field, a Next button and a Save
    /// button, all owned by helper process 2000 (a descendant of the app on the helper's path). <paramref name="embedded"/>:
    /// the web view is a pane of an app window (the usual WebView2 app); otherwise a top-level window of the helper.</summary>
    private static (FakeNode Window, FakeNode Save) BeginWithWebViewForm(Harness h, Harness files, bool embedded = true)
    {
        h.BeginWithApp();
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = files.HelperPath();
        h.Processes.Parents[2000] = AppPid(h);
        var view = new FakeNode("Pane", "Invoice", "", 2000);
        view.Child("Edit", "Amount", "txtAmount")
            .Child("Button", "Next", "btnNext")
            .Child("Button", "Save", "btnSave");
        FakeNode w;
        if (embedded)
        {
            w = new FakeNode("Window", "Rechnung", "InvoiceForm", AppPid(h));
            w.Add(view);
        }
        else
        {
            w = new FakeNode("Window", "Rechnung", "", 2000);
            w.Add(view);
        }
        h.Desktop.Windows.Insert(0, w);
        h.Desktop.Foreground = w;
        return (w, view.Find("btnSave"));
    }

    [Theory]
    [InlineData("ErpDemo.exe")]
    [InlineData("msedgewebview2.exe")]
    public void A_write_control_in_a_web_view_needs_write_true_and_is_never_repaired_or_probed(string listedExe)
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl(listedExe));
        var (_, save) = BeginWithWebViewForm(h, files);

        var e = h.Err("act", Act(Id("btnSave"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        e = h.Err("act", Act(Id("btnSave"), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; repair mode never acts on it", e["message"]!.GetValue<string>());
        e = h.Err("act", Probe(Id("btnSave")), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; probe mode never acts on it", e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);

        // A click on another control that would land on the Save button.
        h.Desktop.InputReceiver = save;
        e = h.Err("act", Act(Id("btnNext"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the element under the pointer or with the keyboard focus is a declared write control and needs write: true", e["message"]!.GetValue<string>());
        h.Desktop.InputReceiver = null;

        h.Ok("act", Act(Id("btnSave"), "click", new { write = true }));
        Assert.Equal("btnSave", h.Desktop.Performed[^1].Element.AutomationId);
    }

    [Theory]
    [InlineData("ErpDemo.exe", true)]
    [InlineData("ErpDemo.exe", false)]
    [InlineData("msedgewebview2.exe", true)]
    [InlineData("msedgewebview2.exe", false)]
    public void Keys_in_a_web_view_need_write_true_while_it_holds_a_write_control(string listedExe, bool embedded)
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl(listedExe));
        BeginWithWebViewForm(h, files, embedded);

        var e = h.Err("act", Act(Id("txtAmount"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("could reach a declared write control of this run and needs write: true", e["message"]!.GetValue<string>());
        // A field of the app itself: the run's web view holds the write control all the same.
        h.Desktop.Foreground = (FakeNode)h.Desktop.Windows.Single(w => w.AutomationId == "MainForm");
        h.Err("act", Act(Id("txtUser"), "key", new { value = "Space" }), RpcErrors.PolicyRefusedCode);
        h.Desktop.Foreground = h.Desktop.Windows[0];
        foreach (var key in new[] { "Tab", "Shift+Tab", "Down", "Escape" }) h.Ok("act", Act(Id("txtAmount"), "key", new { value = key }));
        h.Ok("act", Act(Id("txtAmount"), "key", new { value = "Enter", write = true }));
    }

    [Fact]
    public void Without_a_write_control_in_the_run_keys_in_a_web_view_need_no_write_flag()
    {
        // The policy lists the button of another app only: nothing of this run is a write control (as before).
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("Other.exe"));
        BeginWithWebViewForm(h, files);
        h.Ok("act", Act(Id("txtAmount"), "key", new { value = "Enter" }));
        h.Ok("act", Act(Id("btnSave"), "click"));
    }

    // Probe mode clicks a command inside a web view only when the policy lists a write control under the helper's own exe:
    // a page's content can change without the app changing, so the app's entries do not vouch for it (as before).

    private const string NoWebViewWriteControlsRefusal =
        "policy_refused: the policy lists no write control of msedgewebview2.exe, so probe mode clicks only tabs, list and tree items, menu items that open a submenu, and buttons and menu items whose label ends in an ellipsis (...); list the app's write controls in the policy";

    [Theory]
    [InlineData("")]
    [InlineData("""{ "exe": "ErpDemo.exe", "automationId": "btnSave" }""")]
    [InlineData("""{ "exe": "ErpDemo.exe", "automationId": "btnPost" }""")]
    public void Probe_mode_clicks_no_command_in_a_web_view_while_the_policy_lists_only_the_apps_controls(string writeControls)
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, writeControls);
        BeginWithWebViewForm(h, files);
        var e = h.Err("act", Probe(Id("btnNext")), RpcErrors.PolicyRefusedCode);
        Assert.Equal(NoWebViewWriteControlsRefusal, e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);

        // Once an entry names the helper, the web view's commands may be probed.
        using var both = WebViewHarness(files, writeControls + (writeControls.Length > 0 ? ", " : "") + SaveControl("msedgewebview2.exe"));
        BeginWithWebViewForm(both, files);
        both.Ok("act", Probe(Id("btnNext")));
        Assert.Equal("btnNext", both.Desktop.Performed[^1].Element.AutomationId);
    }

    [Fact]
    public void Reading_a_write_control_in_a_web_view_needs_write_true_like_a_native_one()
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("ErpDemo.exe") + ", " + """{ "exe": "ErpDemo.exe", "automationId": "btnPost" }""");
        BeginWithWebViewForm(h, files);
        h.Desktop.Foreground = h.Desktop.Windows.Single(w => w.AutomationId == "MainForm");
        h.Err("act", Act(Id("btnPost"), "read"), RpcErrors.PolicyRefusedCode);
        h.Desktop.Foreground = h.Desktop.Windows[0];
        var e = h.Err("act", Act(Id("btnSave"), "read"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        Assert.Equal("Save", h.Ok("act", Act(Id("btnSave"), "read", new { write = true }))["text"]!.GetValue<string>());
    }

    [Fact]
    public void A_web_view_whose_app_cannot_be_told_counts_as_every_app_of_the_run()
    {
        // The launched process can no longer be inspected (it ended and its helper lives on): the helper's app cannot be
        // told, so a write control of any allowed app of the run holds for it.
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithWebViewForm(h, files, embedded: false);
        var app = AppPid(h);
        h.Processes.Names.Remove(app);
        h.Processes.Paths.Remove(app);
        var e = h.Err("act", Act(Id("btnSave"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        h.Err("act", Act(Id("txtAmount"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        // Probe mode does not take the guess as a listed write control: it refuses commands, naming no app.
        e = h.Err("act", Probe(Id("btnNext")), RpcErrors.PolicyRefusedCode);
        Assert.Contains("the policy lists no write control of msedgewebview2.exe", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void The_apps_of_a_helper_process_are_the_allowed_apps_on_its_parent_chain()
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithWebViewForm(h, files);
        var app = AppPid(h);
        var scope = new Rpa.Runner.Core.Ui.WindowScope(h.Desktop, h.Processes, h.Policy);
        var run = h.Runs.Get(Harness.RunId);
        Assert.Equal(["ErpDemo.exe"], scope.AppExesOf(run, app));
        Assert.Equal(["ErpDemo.exe"], scope.AppExesOf(run, 2000));
        // A renderer under the web view's browser process: the chain passes the helper and reaches the app.
        (h.Processes.Names[2002], h.Processes.Paths[2002], h.Processes.Parents[2002]) = ("msedgewebview2.exe", files.HelperPath(), 2000);
        Assert.Equal(["ErpDemo.exe"], scope.AppExesOf(run, 2002));
        // Another app's web view (same executable, not a descendant of the run): no app of the run.
        h.Processes.Names[2001] = "msedgewebview2.exe";
        h.Processes.Paths[2001] = files.HelperPath();
        h.Processes.Parents[2001] = 9999;
        Assert.Empty(scope.AppExesOf(run, 2001));
        Assert.Empty(scope.AppExesOf(run, 4242));
    }

    /// <summary>A harness whose policy allows Launcher.exe and ErpDemo.exe (and the helper); the run launches Launcher.exe,
    /// which starts ErpDemo.exe (pid 1500), which hosts a web view (helper 2000) with a field, a Save button and a tab.
    /// <paramref name="embedded"/>: the web view is a pane of an ErpDemo.exe window; otherwise a window the helper owns
    /// itself (a pop-up, a drop-down). Dispose the returned file harness when the test ends.</summary>
    private static (Harness H, Harness Files) LauncherWithWebView(bool embedded, string writeControls)
    {
        var files = new Harness(helpers: true);
        var launcher = Path.Combine(files.Root, "apps", "Launcher.exe");
        File.WriteAllText(launcher, "fake");
        var h = new Harness($$"""
            { "allowedApps": [{ "exe": "Launcher.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(launcher)}} },
                              { "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(files.AppPath)}} }],
              "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{System.Text.Json.JsonSerializer.Serialize(files.HelperPattern)}} }],
              "writeControls": [{{writeControls}}] }
            """);
        h.Begin();
        h.Processes.NextName = "Launcher.exe";
        var root = h.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = "Launcher.exe" } })["pid"]!.GetValue<int>();
        (h.Processes.Names[1500], h.Processes.Paths[1500], h.Processes.Parents[1500]) = ("ErpDemo.exe", files.AppPath, root);
        (h.Processes.Names[2000], h.Processes.Paths[2000], h.Processes.Parents[2000]) = ("msedgewebview2.exe", files.HelperPath(), 1500);
        h.Desktop.Windows.Add(new FakeNode("Window", "ERP", "MainForm", 1500));
        var view = new FakeNode("Pane", "Invoice", "", 2000);
        view.Child("Edit", "Amount", "txtAmount").Child("Button", "Save", "btnSave");
        var tabs = new FakeNode("Tab", "", "", 2000);
        tabs.Child("TabItem", "Freigabe", "tabFreigabe");
        view.Add(tabs);
        var w = new FakeNode("Window", "Rechnung", embedded ? "InvoiceForm" : "", embedded ? 1500 : 2000);
        w.Add(view);
        h.Desktop.Windows.Insert(0, w);
        h.Desktop.Foreground = w;
        return (h, files);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void A_web_view_of_an_app_a_launcher_started_counts_as_that_app(bool embedded)
    {
        // The helper descends from Launcher.exe through ErpDemo.exe; the controls are listed under ErpDemo.exe.
        var (h, files) = LauncherWithWebView(embedded, SaveControl("ErpDemo.exe") + """, { "exe": "ErpDemo.exe", "automationId": "tabFreigabe" }""");
        using var _ = files;
        using var __ = h;

        var e = h.Err("act", Act(Id("btnSave"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        e = h.Err("act", Act(Id("txtAmount"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("could reach a declared write control", e["message"]!.GetValue<string>());
        // A key without a target while the focus is on the Save button.
        h.Desktop.Focused = h.Desktop.Windows[0].Find("btnSave");
        h.Err("act", new { runId = Harness.RunId, action = "key", value = "Space", timeoutMs = 0 }, RpcErrors.PolicyRefusedCode);
        // A declared tab, which repair and probe mode would otherwise click.
        e = h.Err("act", Act(Id("tabFreigabe"), "click", new { mode = "repair" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; repair mode never acts on it", e["message"]!.GetValue<string>());
        e = h.Err("act", Probe(Id("tabFreigabe")), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; probe mode never acts on it", e["message"]!.GetValue<string>());
        e = h.Err("act", Probe(Id("btnSave")), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is a declared write control; probe mode never acts on it", e["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);

        h.Ok("act", Act(Id("btnSave"), "click", new { write = true }));
    }

    [Fact]
    public void A_helper_also_listed_as_an_allowed_app_still_counts_as_the_app_it_descends_from()
    {
        // allowedApps also names the helper's executable at its exact path: for write controls it stays a helper.
        using var files = new Harness(helpers: true);
        using var h = new Harness($$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(files.AppPath)}} },
                              { "exe": "msedgewebview2.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(files.HelperPath())}} }],
              "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{System.Text.Json.JsonSerializer.Serialize(files.HelperPattern)}} }],
              "writeControls": [{{SaveControl("ErpDemo.exe")}}] }
            """);
        BeginWithWebViewForm(h, files, embedded: false);
        var e = h.Err("act", Act(Id("btnSave"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        h.Err("act", Act(Id("txtAmount"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void An_entry_naming_the_helper_gates_keys_only_where_the_control_is_in_a_helper()
    {
        // The policy lists a web view's control under the helper's exe; a native control of the app has the same id.
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, """{ "exe": "msedgewebview2.exe", "automationId": "btnSignIn" }""");
        var w = h.BeginWithApp();
        h.Ok("act", Act(Id("txtUser"), "key", new { value = "Enter" }));
        h.Ok("act", Act(Id("btnSignIn"), "click"));
        // The same id in a web view of the run: the key rule engages.
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = files.HelperPath();
        h.Processes.Parents[2000] = AppPid(h);
        var view = new FakeNode("Pane", "Sign-in page", "", 2000);
        view.Child("Button", "Sign in", "btnSignIn");
        w.Add(view);
        var e = h.Err("act", Act(Id("txtUser"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("could reach a declared write control", e["message"]!.GetValue<string>());
    }

    /// <summary>Begins a run with a window whose web view holds a declared container (<c>invoiceForm</c>) with a button
    /// <paramref name="depth"/> levels of groups below it.</summary>
    private static void BeginWithNestedForm(Harness h, Harness files, int depth, string container = "invoiceForm")
    {
        h.BeginWithApp();
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = files.HelperPath();
        h.Processes.Parents[2000] = AppPid(h);
        var w = new FakeNode("Window", "Rechnung", "InvoiceForm", AppPid(h));
        var form = new FakeNode("Group", "", container, 2000);
        var cur = form;
        for (var i = 0; i < depth; i++)
        {
            var g = new FakeNode("Group", "", "", 2000);
            cur.Add(g);
            cur = g;
        }
        cur.Child("Button", "Weiter", "deepBtn");
        w.Add(form);
        h.Desktop.Windows.Insert(0, w);
        h.Desktop.Foreground = w;
    }

    [Theory]
    [InlineData(10)]
    [InlineData(70)]
    [InlineData(250)]
    public void A_control_deep_inside_a_declared_container_is_a_write_control(int depth)
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, """{ "exe": "ErpDemo.exe", "automationId": "invoiceForm" }""");
        BeginWithNestedForm(h, files, depth);
        var e = h.Err("act", Act(Id("deepBtn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        h.Ok("act", Act(Id("deepBtn"), "click", new { write = true }));
    }

    [Fact]
    public void A_target_nested_deeper_than_the_runner_checks_is_refused_unless_it_is_a_write()
    {
        // Nothing declared on the way, but the window is out of reach: whether a write control holds it cannot be told.
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithNestedForm(h, files, 300, container: "");
        var e = h.Err("act", Act(Id("deepBtn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is nested too deep to check against the policy's write controls", e["message"]!.GetValue<string>());
        e = h.Err("act", Act(Id("deepBtn"), "click", new { mode = "probe" }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is nested too deep to check against the policy's write controls", e["message"]!.GetValue<string>());
        h.Ok("act", Act(Id("deepBtn"), "click", new { write = true }));
        // Within reach and nothing declared: as before.
        using var shallow = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithNestedForm(shallow, files, 200, container: "");
        shallow.Ok("act", Act(Id("deepBtn"), "click"));

        // The boundary. The button sits depth + 2 levels below its window (the groups, the form, then the window), and
        // the walk checks MaxWriteControlDepth nodes: the button and its ancestors up to MaxWriteControlDepth - 1 levels.
        const int lastChecked = RunnerService.MaxWriteControlDepth - 1 - 2;
        using var deepest = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithNestedForm(deepest, files, lastChecked, container: "");
        deepest.Ok("act", Act(Id("deepBtn"), "click"));
        // There the window itself is still checked: a declared window holds.
        using var declared = WebViewHarness(files, """{ "exe": "ErpDemo.exe", "automationId": "InvoiceForm" }""");
        BeginWithNestedForm(declared, files, lastChecked, container: "");
        e = declared.Err("act", Act(Id("deepBtn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        // One level deeper the window is out of reach, so the target is refused.
        using var first = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        BeginWithNestedForm(first, files, lastChecked + 1, container: "");
        e = first.Err("act", Act(Id("deepBtn"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: the target is nested too deep to check against the policy's write controls", e["message"]!.GetValue<string>());
        first.Ok("act", Act(Id("deepBtn"), "click", new { write = true }));
    }

    [Theory]
    [InlineData("Other.exe")]
    [InlineData("ErpDemo.exe")]
    public void A_web_view_shown_in_another_apps_window_counts_as_that_app_too(string listedExe)
    {
        // One run launched ErpDemo.exe and Other.exe. The web view's browser process is shared (same user data folder),
        // so it is a child of ErpDemo.exe, the app that started it first, while the control shows in Other.exe's window.
        using var files = new Harness(helpers: true);
        var otherPath = Path.Combine(files.Root, "apps", "Other.exe");
        File.WriteAllText(otherPath, "fake");
        using var h = new Harness($$"""
            { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(files.AppPath)}} },
                              { "exe": "Other.exe", "path": {{System.Text.Json.JsonSerializer.Serialize(otherPath)}} }],
              "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{System.Text.Json.JsonSerializer.Serialize(files.HelperPattern)}} }],
              "writeControls": [{{SaveControl(listedExe)}}] }
            """);
        h.BeginWithApp();
        h.Processes.NextName = "Other.exe";
        var other = h.Ok("app.launch", new { runId = Harness.RunId, app = new { exe = "Other.exe" } })["pid"]!.GetValue<int>();
        (h.Processes.Names[2000], h.Processes.Paths[2000], h.Processes.Parents[2000]) = ("msedgewebview2.exe", files.HelperPath(), AppPid(h));
        var w = new FakeNode("Window", "Other", "OtherForm", other);
        var view = new FakeNode("Pane", "Page", "", 2000);
        view.Child("Button", "Save", "btnSave");
        w.Add(view);
        h.Desktop.Windows.Insert(0, w);
        h.Desktop.Foreground = w;

        var e = h.Err("act", Act(Id("btnSave"), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal(WebViewWritesNeedWrite, e["message"]!.GetValue<string>());
        h.Ok("act", Act(Id("btnSave"), "click", new { write = true }));
    }

    [Fact]
    public void An_entry_naming_the_helper_counts_where_the_controls_process_cannot_be_identified()
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, """{ "exe": "msedgewebview2.exe", "automationId": "btnPay" }""");
        var w = h.BeginWithApp();
        // A native control of the app (an identified process that is no helper) with the same id: no gate (as on main).
        w.Child("Button", "Pay", "btnPay");
        h.Ok("act", Act(Id("txtUser"), "key", new { value = "Enter" }));
        // The same id in a process that ended or cannot be opened (no exe name, no path): it counts as held.
        var view = new FakeNode("Pane", "Checkout", "", 2000);
        view.Child("Button", "Pay", "btnPay");
        w.Add(view);
        var e = h.Err("act", Act(Id("txtUser"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
        Assert.Contains("could reach a declared write control", e["message"]!.GetValue<string>());
        // Its name known but not its path (access denied): held as well.
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Err("act", Act(Id("txtUser"), "key", new { value = "Enter" }), RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Another_applications_web_view_gets_no_access_from_the_apps_write_controls()
    {
        using var files = new Harness(helpers: true);
        using var h = WebViewHarness(files, SaveControl("ErpDemo.exe"));
        h.BeginWithApp();
        h.Processes.Names[2001] = "msedgewebview2.exe";
        h.Processes.Paths[2001] = files.HelperPath();
        h.Processes.Parents[2001] = 9999;
        var other = new FakeNode("Window", "Other app", "", 2001);
        other.Child("Edit", "Amount", "txtAmount").Child("Button", "Save", "btnSave");
        h.Desktop.Windows.Add(other);
        h.Err("act", Act(Id("btnSave"), "click", new { write = true }), RpcErrors.NotFoundCode);
        h.Err("act", Act(Id("txtAmount"), "key", new { value = "Enter", write = true }), RpcErrors.NotFoundCode);
        // Its Save button is not the run's, so the run's own keys stay ungated (as before).
        h.Ok("act", Act(Id("txtUser"), "key", new { value = "Enter" }));
        Assert.All(h.Desktop.Performed, op => Assert.NotEqual(2001, op.Element.ProcessId));
    }

    // clipboard.read (policy clipboardRead).

    private const string Code = "988 374";

    /// <summary>The run's app process (the one app.launch started).</summary>
    private static int AppPid(Harness h) => h.Processes.Names.First(kv => kv.Value == "ErpDemo.exe").Key;

    /// <summary>Clicks the main window's btnInner, which (as an app's Copy button) copies the text from the run's app:
    /// the app's process owns the clipboard and its sequence number moves on.</summary>
    private static void CopyInApp(Harness h, string? text)
    {
        h.Desktop.OnPerform = op =>
        {
            if (op.Element.AutomationId == "btnInner") h.Desktop.Copy(text, op.Element.ProcessId);
            return null;
        };
        h.Ok("act", Act(Id("btnInner"), "click"));
    }

    [Fact]
    public void Clipboard_read_is_refused_without_the_policy_flag_and_never_touches_the_clipboard()
    {
        _h.BeginWithApp();
        CopyInApp(_h, Code);
        var e = _h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("clipboardRead", e["message"]!.GetValue<string>());
        Assert.DoesNotContain(Code, e.ToJsonString());
        Assert.Equal(0, _h.Desktop.ClipboardReads);
    }

    [Fact]
    public async Task What_a_run_copied_is_off_the_clipboard_once_the_run_ends()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.Desktop.ClipboardText = "copied before the run";
        h.BeginWithApp();
        Assert.Null(h.Desktop.ClipboardText);
        Assert.Equal(1, h.Desktop.ClipboardClears);
        h.Processes.ClosesOnRequest.Add(h.Processes.Names.Keys.Single());
        CopyInApp(h, Code);
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        h.Ok("run.end", new { runId = Harness.RunId });
        await h.Runs.WaitForCleanupAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Null(h.Desktop.ClipboardText);
        Assert.Null(h.Desktop.ClipboardOwnerPid);
        Assert.Equal(2, h.Desktop.ClipboardClears);
    }

    [Fact]
    public void Clipboard_read_is_refused_while_another_application_holds_the_foreground()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        var w = h.BeginWithApp();
        CopyInApp(h, Code);
        h.Processes.Names[777] = "notepad.exe";
        h.Processes.Paths[777] = Path.Combine(h.Root, "Windows", "notepad.exe");
        h.Desktop.Foreground = new FakeNode("Window", "Untitled - Notepad", "", 777);
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("foreground", e["message"]!.GetValue<string>());
        Assert.DoesNotContain(Code, e.ToJsonString());
        // Never brought back for a clipboard read: the text on the clipboard may be the other application's.
        Assert.NotSame(w, h.Desktop.Foreground);
        // No foreground window at all, and an OS surface in front, are refused too.
        h.Desktop.Foreground = null;
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        h.Processes.Names[4242] = "ShellExperienceHost.exe";
        h.Desktop.Foreground = new FakeNode("Window", "New notification", "", 4242);
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Equal(0, h.Desktop.ClipboardReads);
    }

    [Fact]
    public void Clipboard_read_returns_a_fresh_copy_of_the_runs_app_and_never_logs_it()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true", fileLog: true);
        h.BeginWithApp();
        CopyInApp(h, Code + " \u00fc\u20ac");
        var r = h.Ok("clipboard.read", new { runId = Harness.RunId });
        Assert.Equal(Code + " \u00fc\u20ac", r["text"]!.GetValue<string>());
        Assert.Contains("clipboard.read", h.LogText());
        Assert.DoesNotContain(Code, h.LogText());
        // Read again after the same act: the clipboard still changed since it.
        Assert.Equal(Code + " \u00fc\u20ac", h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        // The app emptied the clipboard: no text reads as empty text.
        h.Desktop.Copy(null, AppPid(h));
        Assert.Equal("", h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        // A newer act that copied nothing: the clipboard has not changed since the run's most recent act.
        h.Ok("act", Act(Id("btnSignIn"), "click"));
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("not changed since the run's last act", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void Clipboard_read_is_refused_when_another_application_owns_the_clipboard()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.BeginWithApp();
        h.Processes.Names[777] = "KeePass.exe";
        h.Processes.Paths[777] = Path.Combine(h.Root, "KeePass", "KeePass.exe");
        // The run's app copied, then a password manager (or a person in another app) copied a password right after it,
        // while the run's window kept the foreground.
        CopyInApp(h, Code);
        h.Desktop.Copy("hunter2-password", 777);
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("a window of \"KeePass.exe\" owns it", e["message"]!.GetValue<string>());
        Assert.DoesNotContain("hunter2", e.ToJsonString());
        // The owner is checked while the clipboard is open, before any text is copied out of it.
        Assert.Equal(1, h.Desktop.ClipboardReads);
        Assert.Equal(0, h.Desktop.ClipboardTextReads);
        // Even a copy the run's own act set off: a process outside the run owns it.
        h.Desktop.OnPerform = op => { h.Desktop.Copy("hunter2-password", 777); return null; };
        h.Ok("act", Act(Id("btnInner"), "click"));
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        // No owner window at all (copied without one, or the owner window is gone) is refused too.
        h.Desktop.Copy("hunter2-password", null);
        e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("no window owns the clipboard", e["message"]!.GetValue<string>());
        Assert.Equal(0, h.Desktop.ClipboardTextReads);
    }

    [Fact]
    public void Clipboard_read_is_refused_when_the_clipboard_has_not_changed_since_the_runs_last_act()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.BeginWithApp();
        // Text already on the clipboard before the run acted (here even owned by the run's app: a person copied in it).
        h.Desktop.Copy("hunter2-password", AppPid(h));
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("has not acted yet", e["message"]!.GetValue<string>());
        Assert.Equal(0, h.Desktop.ClipboardReads);
        // An act that copies nothing: the sequence number is the one recorded before it.
        h.Ok("act", Act(Id("btnSignIn"), "click"));
        e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("has not changed since the run's last act", e["message"]!.GetValue<string>());
        Assert.DoesNotContain("hunter2", e.ToJsonString());
        Assert.Equal(0, h.Desktop.ClipboardTextReads);
        // A refused act counts as an act too: the mark is taken before anything else.
        CopyInApp(h, Code);
        h.Err("act", Act(Id("btnPost"), "click"), RpcErrors.PolicyRefusedCode);
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Clipboard_read_is_refused_more_than_10_seconds_after_the_runs_last_act()
    {
        using var h = new Harness(realTime: false, policyExtra: ", \"clipboardRead\": true");
        var time = h.Time!;
        h.BeginWithApp();
        CopyInApp(h, Code);
        time.Advance(RunnerService.ClipboardFreshness);
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        time.Advance(TimeSpan.FromSeconds(1));
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("within 10 seconds after the run's last act, and 11 seconds have passed", e["message"]!.GetValue<string>());
        Assert.DoesNotContain(Code, e.ToJsonString());
        Assert.Equal(1, h.Desktop.ClipboardReads);
        // A new copying act makes it fresh again.
        CopyInApp(h, Code);
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
    }

    [Fact]
    public void Clipboard_read_with_a_helper_window_in_front_of_a_web_view_app()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true", helpers: true);
        var (_, copy) = WithWebView(h, 2000);
        var app = h.Processes.Names.Keys.Single(k => k != 2000);
        h.Processes.Names[2000] = "msedgewebview2.exe";
        h.Processes.Paths[2000] = h.HelperPath();
        h.Processes.Parents[2000] = app;
        h.Desktop.InputReceiver = copy;
        // The web view copies from its browser process (the helper): the helper owns the clipboard.
        h.Desktop.OnPerform = op => { if (ReferenceEquals(op.Element, copy)) h.Desktop.Copy(Code, 2000); return null; };
        h.Ok("act", Act(CopyButton(), "click"));
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        // A helper's own top-level window in front counts as the run's while the helper descends from the run.
        var helperWindow = new FakeNode("Window", "web view", "", 2000);
        h.Desktop.Windows.Insert(0, helperWindow);
        h.Desktop.Foreground = helperWindow;
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        // The same helper exe outside the run owns no clipboard text the run may read.
        h.Desktop.Foreground = h.Desktop.Windows.Single(w => w.ProcessId == app);
        h.Processes.Names[2001] = "msedgewebview2.exe";
        h.Processes.Paths[2001] = h.HelperPath();
        h.Desktop.Copy("hunter2-password", 2001);
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        h.Desktop.Copy(Code, 2000);
        h.Desktop.Foreground = helperWindow;
        h.Processes.Parents[2000] = 9999;
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
    }

    [Fact]
    public void Clipboard_read_refuses_more_than_1000_characters_without_returning_any()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.BeginWithApp();
        CopyInApp(h, new string('7', RunnerService.MaxClipboardChars));
        Assert.Equal(RunnerService.MaxClipboardChars, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>().Length);
        CopyInApp(h, new string('7', RunnerService.MaxClipboardChars + 1));
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.PolicyRefusedCode);
        Assert.Contains("1000", e["message"]!.GetValue<string>());
        Assert.DoesNotContain("7777", e.ToJsonString());
    }

    [Fact]
    public void Clipboard_read_retries_a_busy_clipboard_then_times_out()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.BeginWithApp();
        CopyInApp(h, Code);
        h.Desktop.ClipboardBusy = 2;
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        Assert.Equal(3, h.Desktop.ClipboardReads);
        h.Desktop.ClipboardBusy = int.MaxValue;
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.TimeoutCode);
        Assert.Contains("clipboard", e["message"]!.GetValue<string>());
    }

    [Fact]
    public void A_clipboard_owner_that_does_not_answer_ends_the_read_with_a_timeout_that_is_not_retried_and_one_thread()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.BeginWithApp();
        CopyInApp(h, Code);
        using var hang = new ManualResetEventSlim();
        h.Desktop.ClipboardHang = hang;
        var e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.TimeoutCode);
        Assert.Contains("did not hand over its text", e["message"]!.GetValue<string>());
        // Not tried again within the request, although the busy clipboard's 2 seconds had not passed.
        Assert.Equal(1, h.Desktop.ClipboardCall.ThreadsStarted);
        // While that read still waits, the next is refused at once: no second thread.
        e = h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.TimeoutCode);
        Assert.Contains("an earlier clipboard read", e["message"]!.GetValue<string>());
        Assert.Equal(1, h.Desktop.ClipboardCall.ThreadsStarted);
        Assert.DoesNotContain(Code, e.ToJsonString());

        // Once the owner answers, the waiting read ends and reads work again.
        hang.Set();
        Assert.True(SpinWait.SpinUntil(() => !h.Desktop.ClipboardCall.Busy, TimeSpan.FromSeconds(10)));
        CopyInApp(h, Code);
        Assert.Equal(Code, h.Ok("clipboard.read", new { runId = Harness.RunId })["text"]!.GetValue<string>());
        Assert.Equal(2, h.Desktop.ClipboardCall.ThreadsStarted);
    }

    [Fact]
    public void Clipboard_read_needs_the_active_run_and_a_usable_desktop()
    {
        using var h = new Harness(policyExtra: ", \"clipboardRead\": true");
        h.Desktop.ClipboardText = Code;
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.NoRunCode);
        h.BeginWithApp();
        h.Err("clipboard.read", new { runId = "other" }, RpcErrors.NoRunCode);
        h.Desktop.Session = new SessionState(true, true, true);
        h.Err("clipboard.read", new { runId = Harness.RunId }, RpcErrors.DesktopUnavailableCode);
        Assert.Equal(0, h.Desktop.ClipboardReads);
    }

    // table.read: every row of a grid (GridReader), by row index.

    private static object TableRead(object target, int maxRows = 5000, long timeoutMs = 2000) =>
        new { runId = Harness.RunId, target, maxRows, timeoutMs };

    [Fact]
    public void Table_read_returns_every_row_of_the_grid_sends_no_input_and_logs_only_the_counts()
    {
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        var grid = new FakeGrid(500, prefix: "cell ") { Top = 30 };
        h.Desktop.Grids[w.Find("lstResults").Id] = grid;
        // Another application in front stays in front: a table read needs no foreground.
        h.Processes.Names[777] = "notepad.exe";
        var notepad = new FakeNode("Window", "Untitled - Notepad", "", 777);
        h.Desktop.Foreground = notepad;
        var r = h.Ok("table.read", TableRead(Id("lstResults")));
        Assert.Equal(["Column 0", "Column 1", "Column 2"], r["columns"]!.AsArray().Select(c => c!.GetValue<string>()));
        var rows = r["rows"]!.AsArray();
        Assert.Equal(500, rows.Count);
        Assert.Equal(["cell r0c0", "cell r0c1", "cell r0c2"], rows[0]!.AsArray().Select(c => c!.GetValue<string>()));
        Assert.Equal("cell r499c2", rows[499]![2]!.GetValue<string>());
        Assert.Null(r["hiddenColumns"]);
        Assert.Empty(h.Desktop.Performed);
        Assert.Same(notepad, h.Desktop.Foreground);
        Assert.Equal(30, grid.Top);
        Assert.Contains("table.read candidate=0 rows=500 columns=3", h.LogText());
        Assert.DoesNotContain("cell r", h.LogText());
    }

    [Fact]
    public void Table_read_returns_password_and_credential_like_cells_empty_and_names_their_columns_never_logging_a_value()
    {
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        var grid = new FakeGrid(20) { Headers = ["User", "API key", "Note"] };
        grid.Rows[3][2] = "s3cr3t-value";
        grid.CellNodes[(3, 2)] = new FakeNode("Edit", "Note") { IsPassword = true };
        h.Desktop.Grids[w.Find("lstResults").Id] = grid;
        var r = h.Ok("table.read", TableRead(Id("lstResults")));
        Assert.Equal(["User", "API key", "Note"], r["columns"]!.AsArray().Select(c => c!.GetValue<string>()));
        Assert.Equal(["r3c0", "", ""], r["rows"]![3]!.AsArray().Select(c => c!.GetValue<string>()));
        Assert.Equal("r4c2", r["rows"]![4]![2]!.GetValue<string>());
        Assert.Equal([1, 2], r["hiddenColumns"]!.AsArray().Select(c => c!.GetValue<int>()));
        Assert.DoesNotContain("r3c1", r.ToJsonString());
        Assert.DoesNotContain("s3cr3t", r.ToJsonString());
        Assert.Contains("hiddenColumns=2", h.LogText());
        Assert.DoesNotContain("s3cr3t", h.LogText());
    }

    [Fact]
    public void Table_read_at_the_maximum_fails_with_the_limit_the_count_the_grid_states_and_the_ways_out()
    {
        var w = _h.BeginWithApp();
        _h.Desktop.Grids[w.Find("lstResults").Id] = new FakeGrid(500);
        var e = _h.Err("table.read", TableRead(Id("lstResults"), maxRows: 100), RpcErrors.LimitCode);
        Assert.Equal("limit: the list has more than 100 rows (it says 500). Raise maxRows (up to 10000), or narrow the list with the app's own search or filter first", e["message"]!.GetValue<string>());
        Assert.Equal("limit", e["data"]!["name"]!.GetValue<string>());
    }

    [Fact]
    public void Table_read_refuses_an_element_without_rows_a_password_field_unnumbered_rows_and_bad_params()
    {
        var w = _h.BeginWithApp();
        var e = _h.Err("table.read", TableRead(Id("btnSignIn")), RpcErrors.InvalidParams);
        Assert.Equal("invalid params: the element does not hold rows: a table read needs a grid, a table or a list in details view", e["message"]!.GetValue<string>());
        _h.Desktop.Grids[w.Find("txtPassword").Id] = new FakeGrid(3);
        _h.Err("table.read", TableRead(Id("txtPassword")), RpcErrors.PolicyRefusedCode);
        _h.Desktop.Grids[w.Find("lstResults").Id] = new FakeGrid(3) { Unnumbered = true };
        Assert.StartsWith("invalid params: the element does not number its rows", _h.Err("table.read", TableRead(Id("lstResults")), RpcErrors.InvalidParams)["message"]!.GetValue<string>());
        _h.Err("table.read", TableRead(Id("lstResults"), maxRows: 0), RpcErrors.InvalidParams);
        _h.Err("table.read", TableRead(Id("lstResults"), maxRows: 10001), RpcErrors.InvalidParams);
        _h.Err("table.read", new { runId = Harness.RunId, target = Id("lstResults"), timeoutMs = 100 }, RpcErrors.InvalidParams);
        _h.Err("table.read", new { runId = Harness.RunId, maxRows = 10 }, RpcErrors.InvalidParams);
        _h.Desktop.Session = new SessionState(true, true, true);
        _h.Err("table.read", TableRead(Id("lstResults")), RpcErrors.DesktopUnavailableCode);
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void Table_read_reads_again_from_the_top_when_the_list_changes_and_times_out_while_it_keeps_changing()
    {
        var w = _h.BeginWithApp();
        var changes = 0;
        var grid = new FakeGrid(60) { OnScroll = g => { if (changes++ == 0) g.Rows[12] = ["moved", "x", "y"]; } };
        _h.Desktop.Grids[w.Find("lstResults").Id] = grid;
        var r = _h.Ok("table.read", TableRead(Id("lstResults")));
        Assert.Equal(60, r["rows"]!.AsArray().Count);
        Assert.Equal("moved", r["rows"]![12]![0]!.GetValue<string>());
        Assert.Equal(2, grid.Restores);
        // Rows that change at every scroll: the timeout says why.
        _h.Desktop.Grids[w.Find("lstResults").Id] = new FakeGrid(60) { OnScroll = g => g.Rows[12] = [$"moved {changes++}", "x", "y"] };
        var e = _h.Err("table.read", TableRead(Id("lstResults"), timeoutMs: 500), RpcErrors.TimeoutCode);
        Assert.StartsWith("timeout: the list changed while it was read (", e["message"]!.GetValue<string>());
    }

    // Row targets: act on the one row of a grid whose cell in a column holds a value (GridReader.FindRow).

    private const string Value = "INV-0042";

    private static object Row(string column, string value, string? cell = null) =>
        cell is null ? new { row = new { column, equals = value } } : new { row = new { column, equals = value, cell } };

    private static object InGrid(params object[] after) => Harness.T([new { automationId = "lstResults" }, .. after]);

    private static object RowAct(object target, string action, object? extra = null) => Act(target, action, extra ?? new { timeoutMs = 2000 });

    /// <summary>The Results list as a grid of 100 invoices (a row and a cell element each), scrolled to row 30.</summary>
    private FakeGrid Invoices(Harness h, FakeNode w, int rows = 100)
    {
        var g = new FakeGrid(rows) { Headers = ["Invoice", "Vendor", "Status"] };
        for (var r = 0; r < rows; r++) g.Rows[r] = [$"INV-{r:D4}", $"Vendor {r % 7}", r % 2 == 0 ? "Open" : "Paid"];
        g.AttachTo(w.Find("lstResults"));
        g.Top = 30;
        h.Desktop.Grids[w.Find("lstResults").Id] = g;
        return g;
    }

    [Fact]
    public void A_row_target_acts_on_the_one_row_whose_cell_holds_the_value_and_logs_only_the_counts()
    {
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        var g = Invoices(h, w);
        h.Ok("act", RowAct(InGrid(Row("Invoice", Value)), "doubleClick"));
        var op = Assert.Single(h.Desktop.Performed);
        Assert.Same(g.RowNodes[42], op.Element);
        Assert.False(op.Element.IsOffscreen);
        // A cell of that row, read by its column's header.
        Assert.Equal("Paid", h.Ok("act", RowAct(InGrid(Row("Invoice", "INV-0043", "Status")), "read"))["text"]!.GetValue<string>());
        // A control below the row: the conditions after the row condition are matched within it.
        g.RowNodes[44].Child("Button", "Open", "btnOpen");
        h.Ok("act", RowAct(InGrid(Row("Invoice", "INV-0044"), new { controlType = "Button" }), "click"));
        Assert.Equal("btnOpen", h.Desktop.Performed[^1].Element.AutomationId);
        Assert.Contains("row.find candidate=0 rows=100", h.LogText());
        Assert.DoesNotContain("INV-004", h.LogText());
    }

    [Fact]
    public void A_row_target_fails_on_no_row_and_on_several_rows_with_their_count_and_never_says_the_value()
    {
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        var g = Invoices(h, w);
        var none = h.Err("act", RowAct(InGrid(Row("Invoice", "INV-7777")), "click"), RpcErrors.RowCode);
        Assert.Equal("row: no row of the list holds the value given in column \"Invoice\"", none["message"]!.GetValue<string>());
        Assert.Equal("row", none["data"]!["name"]!.GetValue<string>());
        var several = h.Err("act", RowAct(InGrid(Row("Status", "Paid")), "click"), RpcErrors.RowCode);
        Assert.StartsWith("row: 50 rows of the list hold the value given in column \"Status\"; a row target acts on one row.", several["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);
        Assert.Equal(30, g.Top);
        foreach (var said in new[] { none.ToJsonString(), several.ToJsonString(), h.LogText() })
        {
            Assert.DoesNotContain("INV-7777", said);
            Assert.DoesNotContain("Paid", said);
        }
    }

    [Fact]
    public void A_row_target_refuses_a_hidden_column_before_reading_any_row_and_a_read_of_a_hidden_cell()
    {
        using var h = new Harness(fileLog: true);
        var w = h.BeginWithApp();
        var g = Invoices(h, w);
        g.Headers = ["Invoice", "PIN", "Status"];
        g.Rows[42][1] = "4711";
        var e = h.Err("act", RowAct(InGrid(Row("PIN", "4711")), "click"), RpcErrors.PolicyRefusedCode);
        Assert.Equal("policy_refused: a row target may not look in column \"PIN\": a table read leaves its values out (a password or credential-like field)", e["message"]!.GetValue<string>());
        Assert.Equal(0, g.RowReads);
        // The same refusal for a hidden cell in the column, matched or not.
        g.Headers = ["Invoice", "Vendor", "Status"];
        g.CellNodes[(90, 1)].IsPassword = true;
        Assert.Equal(
            "policy_refused: a row target may not look in column \"Vendor\": a table read leaves its values out (a password or credential-like field)",
            h.Err("act", RowAct(InGrid(Row("Vendor", "Vendor 0")), "click"), RpcErrors.PolicyRefusedCode)["message"]!.GetValue<string>());
        // The PIN cell of a row found by another column: no read of it.
        g.Headers = ["Invoice", "PIN", "Status"];
        g.CellNodes[(90, 1)].IsPassword = false;
        Assert.Equal("policy_refused: reading a password or credential field is not allowed",
            h.Err("act", RowAct(InGrid(Row("Invoice", Value, "PIN")), "read"), RpcErrors.PolicyRefusedCode)["message"]!.GetValue<string>());
        Assert.Empty(h.Desktop.Performed);
        Assert.DoesNotContain("4711", h.LogText());
    }

    [Fact]
    public void A_row_target_is_only_for_click_doubleClick_type_check_and_read_of_a_cell_in_step_mode_and_only_in_act()
    {
        var w = _h.BeginWithApp();
        Invoices(_h, w);
        var row = InGrid(Row("Invoice", Value));
        Assert.Equal("invalid params: a row target is not allowed with select",
            _h.Err("act", RowAct(row, "select", new { value = "x", timeoutMs = 2000 }), RpcErrors.InvalidParams)["message"]!.GetValue<string>());
        _h.Err("act", RowAct(row, "expand"), RpcErrors.InvalidParams);
        _h.Err("act", RowAct(row, "click", new { mode = "repair", timeoutMs = 2000 }), RpcErrors.PolicyRefusedCode);
        _h.Err("act", RowAct(row, "click", new { mode = "probe", timeoutMs = 2000 }), RpcErrors.PolicyRefusedCode);
        Assert.Equal("invalid params: a read of a row reads one of its cells: give cell, and no condition after the row",
            _h.Err("act", RowAct(row, "read"), RpcErrors.InvalidParams)["message"]!.GetValue<string>());
        _h.Err("act", RowAct(InGrid(Row("Invoice", Value, "Status"), new { controlType = "Text" }), "read"), RpcErrors.InvalidParams);
        foreach (var method in new[] { "resolve", "isVisible", "table.read" })
            Assert.Equal("invalid params: target.path[1]: a row condition is only allowed in act",
                _h.Err(method, new { runId = Harness.RunId, target = row, maxRows = 10, timeoutMs = 100 }, RpcErrors.InvalidParams)["message"]!.GetValue<string>());
        Assert.Empty(_h.Desktop.Performed);
    }

    [Fact]
    public void A_condition_with_a_key_the_runner_does_not_know_is_refused_never_ignored_and_a_row_condition_stands_alone()
    {
        var w = _h.BeginWithApp();
        Invoices(_h, w);
        string Refused(object target) => _h.Err("act", RowAct(target, "click"), RpcErrors.InvalidParams)["message"]!.GetValue<string>();
        Assert.Equal("invalid params: target.path[0] has the unknown key \"visible\"", Refused(Harness.T(new { automationId = "btnPost", visible = true })));
        Assert.Equal("invalid params: target.path[1] holds row alone: a row condition takes no other key",
            Refused(InGrid(new { controlType = "DataItem", row = new { column = "Invoice", equals = Value } })));
        Assert.Equal("invalid params: target.path[1].row has the unknown key \"contains\"", Refused(InGrid(new { row = new { column = "Invoice", contains = "INV" } })));
        Assert.Equal("invalid params: target.path[0]: a row condition must follow the condition that finds the grid", Refused(Harness.T(Row("Invoice", Value))));
        Assert.Equal("invalid params: target.path has more than one row condition", Refused(InGrid(Row("Invoice", Value), Row("Status", "Open"))));
        Assert.Equal("invalid params: target.path[1].row.equals must not be empty", Refused(InGrid(Row("Invoice", ""))));
        Assert.Equal("invalid params: target.path[1].row.column must be a header text or a column index from 0 to 199", Refused(InGrid(new { row = new { column = 200, equals = Value } })));
        Assert.Equal("invalid params: target.fallbacks: a target with a row condition has no fallbacks",
            Refused(new { path = new object[] { new { automationId = "lstResults" }, Row("Invoice", Value) }, fallbacks = new[] { Harness.T(new { automationId = "lstResults" }) } }));
        Assert.Empty(_h.Desktop.Performed);
    }
}
