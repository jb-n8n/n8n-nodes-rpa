using Rpa.Runner.Core.Policy;
using Rpa.Runner.Core.Protocol;

namespace Rpa.Runner.Core.Tests;

public class PolicyTests
{
    private static readonly string Pinned = Path.Combine(Path.GetTempPath(), "erp", "ErpDemo.exe");
    private static string J(string s) => System.Text.Json.JsonSerializer.Serialize(s);

    private static readonly string Example = $$"""
        { "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{J(Pinned)}} }],
          "writeControls": [{ "exe": "ErpDemo.exe", "automationId": "btnPost" }],
          "gatedKeys": ["Ctrl+S", "F11"], "maxFileBytes": 20971520 }
        """;

    [Fact]
    public void Parses_the_contract_example_with_a_pinned_path()
    {
        var p = RunnerPolicy.Parse(Example);
        Assert.True(p.IsAllowedExe("erpdemo.EXE"));
        Assert.False(p.IsAllowedExe("notepad.exe"));
        Assert.True(p.IsWriteControl("ERPDEMO.exe", "btnPost"));
        Assert.False(p.IsWriteControl("ErpDemo.exe", "BTNPOST"));
        Assert.False(p.IsWriteControl("Other.exe", "btnPost"));
        Assert.True(p.IsGatedKey(KeyChord.Parse("ctrl+s")));
        Assert.True(p.IsGatedKey(KeyChord.Parse("f11")));
        Assert.True(p.IsGatedKey(KeyChord.Parse("Ctrl+Shift+S"))); // extra modifiers are gated too
        Assert.False(p.IsGatedKey(KeyChord.Parse("Shift+S")));
        Assert.Equal(20971520, p.MaxFileBytes);
        var app = Assert.Single(p.AllowedApps);
        Assert.False(app.AllowUserWritable);
        Assert.Empty(app.AllowedArgs);
    }

    [Fact]
    public void Defaults_the_file_limit_and_empty_lists()
    {
        var p = RunnerPolicy.Parse("{}");
        Assert.Equal(RunnerPolicy.DefaultMaxFileBytes, p.MaxFileBytes);
        Assert.Empty(p.AllowedApps);
    }

    [Theory]
    [InlineData("""{ "allowedApp": [] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "/opt/erp/ErpDemo.exe", "signer": "x" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "C:\\apps\\ErpDemo.exe", "path": "/opt/erp/ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "relative/ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "/opt/erp/Other.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "\\\\server\\share\\ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "//server/share/ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "\\\\?\\C:\\ErpDemo.exe" }] }""")]
    [InlineData("""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": "/opt/erp/ErpDemo.exe", "sha256": "abc" }] }""")]
    [InlineData("""{ "writeControls": [{ "exe": "ErpDemo.exe" }] }""")]
    [InlineData("""{ "gatedKeys": ["Ctrl+Banana"] }""")]
    [InlineData("""{ "maxFileBytes": 0 }""")]
    [InlineData("""{ "maxFileBytes": 1073741824 }""")]
    [InlineData("""{ "maxFileBytes": 37748737 }""")]
    [InlineData("""not json""")]
    public void Refuses_invalid_policies(string json)
    {
        Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => RunnerPolicy.Parse(json));
    }

    [Fact]
    public void Launch_refuses_apps_not_in_the_list()
    {
        var p = RunnerPolicy.Parse(Example);
        var e = Assert.Throws<RpcException>(() => p.ResolveLaunch("/opt/apps/notepad.exe", []));
        Assert.Equal(RpcErrors.PolicyRefusedCode, e.Code);
        Assert.Contains("notepad.exe", e.Message);
    }

    [Fact]
    public void Launch_starts_only_the_pinned_path()
    {
        var p = RunnerPolicy.Parse(Example);
        Assert.Equal(Pinned, p.ResolveLaunch("ErpDemo.exe", []).Path);
        Assert.Equal(Pinned, p.ResolveLaunch(Pinned, []).Path);
        foreach (var other in new[] { Path.Combine(Path.GetTempPath(), "evil", "ErpDemo.exe"), "apps/ErpDemo.exe", @"\\server\share\ErpDemo.exe", "//server/share/ErpDemo.exe" })
            Assert.Equal(RpcErrors.PolicyRefusedCode, Assert.Throws<RpcException>(() => p.ResolveLaunch(other, [])).Code);
    }

    [Fact]
    public void Several_pinned_paths_for_one_exe()
    {
        var v1 = Path.Combine(Path.GetTempPath(), "v1", "ErpDemo.exe");
        var v2 = Path.Combine(Path.GetTempPath(), "v2", "ErpDemo.exe");
        var p = RunnerPolicy.Parse($$"""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{J(v1)}} }, { "exe": "ErpDemo.exe", "path": {{J(v2)}} }] }""");
        Assert.Equal(v1, p.ResolveLaunch("ErpDemo.exe", []).Path);
        Assert.Equal(v2, p.ResolveLaunch(v2, []).Path);
        Assert.Equal(RpcErrors.PolicyRefusedCode, Assert.Throws<RpcException>(() => p.ResolveLaunch(Path.Combine(Path.GetTempPath(), "v3", "ErpDemo.exe"), [])).Code);
    }

    [Fact]
    public void Arguments_must_be_an_allowed_list_exactly()
    {
        var p = RunnerPolicy.Parse($$"""{ "allowedApps": [{ "exe": "ErpDemo.exe", "path": {{J(Pinned)}}, "allowedArgs": [["--ui", "v2"], ["--ui", "v1"]] }] }""");
        Assert.Equal(Pinned, p.ResolveLaunch("ErpDemo.exe", ["--ui", "v2"]).Path);
        Assert.Equal(Pinned, p.ResolveLaunch("ErpDemo.exe", []).Path);
        foreach (var args in new[] { new[] { "--ui" }, ["v2", "--ui"], ["--ui", "v2", "--evil"], ["--UI", "v2"] })
            Assert.Equal(RpcErrors.PolicyRefusedCode, Assert.Throws<RpcException>(() => p.ResolveLaunch("ErpDemo.exe", args)).Code);
        var none = RunnerPolicy.Parse(Example);
        Assert.Equal(RpcErrors.PolicyRefusedCode, Assert.Throws<RpcException>(() => none.ResolveLaunch("ErpDemo.exe", ["--ui", "v2"])).Code);
    }

    private static readonly string WebViewDir = Path.Combine(Path.GetTempPath(), "EdgeWebView", "Application");
    private static readonly string HelperPattern = Path.Combine(WebViewDir, "*", "msedgewebview2.exe");

    private static string HelperPolicy(string exe, string pattern) =>
        $$"""{ "helperProcesses": [{ "exe": {{J(exe)}}, "pathPattern": {{J(pattern)}} }] }""";

    [Fact]
    public void Helper_processes_and_clipboard_read_are_off_by_default()
    {
        var p = RunnerPolicy.Parse(Example);
        Assert.Empty(p.HelperProcesses);
        Assert.False(p.ClipboardRead);
        Assert.False(p.IsHelperPath(Path.Combine(WebViewDir, "156.0.4314.56", "msedgewebview2.exe")));
        Assert.True(RunnerPolicy.Parse("""{ "clipboardRead": true }""").ClipboardRead);
        Assert.False(RunnerPolicy.Parse("""{ "clipboardRead": false }""").ClipboardRead);
    }

    [Fact]
    public void A_helper_pattern_matches_exactly_one_path_segment_for_its_star()
    {
        var p = RunnerPolicy.Parse(HelperPolicy("msedgewebview2.exe", HelperPattern));
        var helper = Assert.Single(p.HelperProcesses);
        Assert.Equal("msedgewebview2.exe", helper.Exe);
        Assert.True(p.IsHelperPath(Path.Combine(WebViewDir, "156.0.4314.56", "msedgewebview2.exe")));
        Assert.True(p.IsHelperPath(Path.Combine(WebViewDir, "157.0.1.2", "MSEDGEWEBVIEW2.EXE")));
        Assert.True(p.IsHelperPath(Path.Combine(WebViewDir.ToUpperInvariant(), "157.0.1.2", "msedgewebview2.exe")));
        Assert.False(p.IsHelperPath(null));
        Assert.False(p.IsHelperPath(Path.Combine(WebViewDir, "msedgewebview2.exe")));                  // no version segment
        Assert.False(p.IsHelperPath(Path.Combine(WebViewDir, "156.0", "sub", "msedgewebview2.exe")));  // two segments
        Assert.False(p.IsHelperPath(Path.Combine(WebViewDir, "156.0", "other.exe")));
        Assert.False(p.IsHelperPath(Path.Combine(Path.GetTempPath(), "Elsewhere", "Application", "156.0", "msedgewebview2.exe")));
        Assert.False(p.IsHelperPath(Path.Combine(WebViewDir, "156.0", "..", "..", "msedgewebview2.exe")));
        // A helper is never an app app.launch may start.
        Assert.False(p.IsAllowedExe("msedgewebview2.exe"));
        Assert.Equal(RpcErrors.PolicyRefusedCode, Assert.Throws<RpcException>(() => p.ResolveLaunch("msedgewebview2.exe", [])).Code);
    }

    [Fact]
    public void Refuses_invalid_helper_processes()
    {
        var sep = Path.DirectorySeparatorChar;
        var invalid = new[]
        {
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "156.0", "msedgewebview2.exe")),                 // no star
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "*", "*", "msedgewebview2.exe")),                // two stars
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "156*", "msedgewebview2.exe")),                  // star inside a segment
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "*", "msedge?ebview2.exe")),                     // another wildcard
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "*")),                                           // star as the file
            HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "*", "other.exe")),                              // file is not exe
            HelperPolicy("msedgewebview2.exe", $"EdgeWebView{sep}*{sep}msedgewebview2.exe"),                             // relative
            HelperPolicy("msedgewebview2.exe", @"\\server\share\*\msedgewebview2.exe"),                                  // UNC
            HelperPolicy("msedgewebview2.exe", "//server/share/*/msedgewebview2.exe"),
            HelperPolicy(Path.Combine("x", "msedgewebview2.exe"), HelperPattern),                                        // exe with a folder
            HelperPolicy("*.exe", HelperPattern),
            """{ "helperProcesses": [{ "exe": "msedgewebview2.exe" }] }""",
            $$"""{ "helperProcesses": [{ "exe": "msedgewebview2.exe", "pathPattern": {{J(HelperPattern)}}, "signer": "x" }] }""",
            """{ "clipboardRead": "yes" }""",
        };
        foreach (var json in invalid)
            Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => RunnerPolicy.Parse(json));
    }

    [Fact]
    public void A_helper_pattern_in_a_folder_someone_other_than_an_administrator_can_change_is_refused()
    {
        var p = RunnerPolicy.Parse(HelperPolicy("msedgewebview2.exe", HelperPattern));
        Assert.Equal(WebViewDir, Assert.Single(p.HelperProcesses).Folder);

        // The fixed folder (the one holding the * folder) is what the check is asked about.
        var asked = new List<string>();
        p.CheckHelperFolders(path => { asked.Add(path); return null; }, "policy.json");
        Assert.Equal([WebViewDir], asked);

        const string why = "BUILTIN\\Users can create files or folders in \"x\"";
        var e = Assert.Throws<RunnerPolicy.InvalidPolicyException>(() =>
            p.CheckHelperFolders(path => string.Equals(path, WebViewDir, StringComparison.Ordinal) ? why : null, "policy.json"));
        Assert.Equal(
            $"policy.json: the helper process pattern \"{HelperPattern}\" is refused because {why}; install the helper where " +
            "only administrators can change files (for WebView2, the machine-wide runtime under Program Files) or remove the pattern",
            e.Message);

        // Without helper processes nothing is asked.
        asked.Clear();
        RunnerPolicy.Parse(Example).CheckHelperFolders(path => { asked.Add(path); return "never"; }, "policy.json");
        Assert.Empty(asked);
    }

    [Fact]
    public void The_fixed_folder_of_a_pattern_at_the_top_of_a_drive_is_the_drive_itself()
    {
        var root = Path.GetPathRoot(Path.GetTempPath())!;
        var p = RunnerPolicy.Parse(HelperPolicy("msedgewebview2.exe", Path.Combine(root, "*", "msedgewebview2.exe")));
        Assert.Equal(root, Assert.Single(p.HelperProcesses).Folder);
    }

    [Fact]
    public void The_places_of_a_helper_program_are_its_folders_from_the_star_down_then_the_program()
    {
        var p = RunnerPolicy.Parse(HelperPolicy("msedgewebview2.exe", Path.Combine(WebViewDir, "*", "sub", "msedgewebview2.exe")));
        var exe = Path.Combine(WebViewDir, "156.0", "sub", "msedgewebview2.exe");
        Assert.Equal([Path.Combine(WebViewDir, "156.0"), Path.Combine(WebViewDir, "156.0", "sub"), exe], p.HelperPlacesOf(exe));
        var simple = RunnerPolicy.Parse(HelperPolicy("msedgewebview2.exe", HelperPattern));
        exe = Path.Combine(WebViewDir, "156.0", "msedgewebview2.exe");
        Assert.Equal([Path.Combine(WebViewDir, "156.0"), exe], simple.HelperPlacesOf(exe));
        // A path no pattern matches has no places.
        Assert.Empty(simple.HelperPlacesOf(Path.Combine(WebViewDir, "msedgewebview2.exe")));
    }
}

public class ProcessAncestryTests
{
    private static readonly DateTime T0 = new(2026, 10, 29, 10, 0, 0, DateTimeKind.Utc);

    private sealed class Scripted : Rpa.Runner.Core.Ui.SystemProcessHost
    {
        public Dictionary<int, (int Parent, DateTime Start)> Table { get; } = [];
        public override int? GetParentPid(int pid) => Table.TryGetValue(pid, out var t) ? t.Parent : null;
        protected override DateTime? GetStartTime(int pid) => Table.TryGetValue(pid, out var t) ? t.Start : null;

        /// <summary>What Start does right after it started the process.</summary>
        public void Launched(int pid) => NoteStarted(pid);
    }

    [Fact]
    public void A_parent_link_counts_only_when_the_parent_started_first()
    {
        var h = new Scripted();
        h.Table[100] = (1, T0);                        // launched
        h.Launched(100);
        h.Table[200] = (100, T0.AddSeconds(5));        // its real child
        h.Table[300] = (200, T0.AddSeconds(6));        // grandchild
        h.Table[400] = (500, T0.AddSeconds(1));        // claims parent 500 ...
        h.Table[500] = (100, T0.AddSeconds(9));        // ... which is a reused id that started later
        Assert.True(h.IsDescendantOf(200, [100]));
        Assert.True(h.IsDescendantOf(300, [100]));
        Assert.False(h.IsDescendantOf(400, [100]));
        Assert.False(h.IsDescendantOf(100, [200]));
    }

    [Fact]
    public void A_launched_id_that_another_process_got_after_the_launched_process_ended_is_not_the_runs()
    {
        var h = new Scripted();
        h.Table[100] = (1, T0);                        // the run launched it
        h.Launched(100);
        h.Table[200] = (100, T0.AddSeconds(2));        // its helper
        Assert.True(h.IsLaunched(100));
        Assert.True(h.IsDescendantOf(200, [100]));

        // The app ends, another program gets id 100 and starts a process of its own: that process started after its
        // parent, so the parent link alone would let it pass.
        h.Table[100] = (7, T0.AddMinutes(5));
        h.Table[300] = (100, T0.AddMinutes(6));
        Assert.False(h.IsLaunched(100));
        Assert.False(h.IsDescendantOf(300, [100]));
        // The old helper's parent link points at the newer process now (which started after it): not the run's either.
        Assert.False(h.IsDescendantOf(200, [100]));

        // Nothing holds the id (its start cannot be read): never the run's.
        h.Table.Remove(100);
        Assert.False(h.IsLaunched(100));
        Assert.False(h.IsDescendantOf(300, [100]));
    }

    [Fact]
    public void A_process_this_host_did_not_start_is_never_a_root()
    {
        var h = new Scripted();
        h.Table[100] = (1, T0);
        h.Table[200] = (100, T0.AddSeconds(5));
        Assert.False(h.IsLaunched(100));
        Assert.False(h.IsDescendantOf(200, [100]));
        // A process whose start cannot be read when it is started is not recorded (fail closed).
        h.Launched(999);
        Assert.False(h.IsLaunched(999));
    }

    [Fact]
    public void Real_processes_on_this_machine()
    {
        if (!OperatingSystem.IsLinux()) return;
        var h = new Rpa.Runner.Core.Ui.SystemProcessHost();
        var me = Environment.ProcessId;
        var parent = h.GetParentPid(me)!.Value;
        // Not started by this host: never a root.
        Assert.False(h.IsLaunched(parent));
        Assert.False(h.IsDescendantOf(me, [parent]));

        var shell = h.Start("/bin/sh", ["-c", "sleep 30 & wait"]);
        try
        {
            Assert.True(h.IsLaunched(shell));
            var child = 0;
            for (var i = 0; i < 100 && child == 0; i++)
            {
                child = Directory.GetDirectories("/proc")
                    .Select(d => int.TryParse(Path.GetFileName(d), out var n) ? n : 0)
                    .FirstOrDefault(n => n > 0 && h.GetParentPid(n) == shell);
                if (child == 0) Thread.Sleep(50);
            }
            Assert.NotEqual(0, child);
            Assert.True(h.IsDescendantOf(child, [shell]));
            Assert.False(h.IsDescendantOf(shell, [child]));
        }
        finally
        {
            h.KillTree(shell);
        }
        // Stopped: its id is no longer the run's, whoever gets it next.
        Assert.False(h.IsLaunched(shell));
    }
}

public class KeyChordTests
{
    [Theory]
    [InlineData("Enter", "Enter")]
    [InlineData("return", "Enter")]
    [InlineData("Tab", "Tab")]
    [InlineData("ctrl+s", "Ctrl+S")]
    [InlineData("Shift+Control+s", "Ctrl+Shift+S")]
    [InlineData("F5", "F5")]
    [InlineData("alt+f4", "Alt+F4")]
    [InlineData("Ctrl + Shift + Esc", "Ctrl+Shift+Escape")]
    [InlineData("Alt", "Alt")]
    [InlineData("shift+ctrl", "Ctrl+Shift")]
    [InlineData("Ctrl+Shift", "Ctrl+Shift")]
    [InlineData("Win+Alt", "Alt+Win")]
    public void Normalises(string input, string expected) => Assert.Equal(expected, KeyChord.Parse(input).ToString());

    [Theory]
    [InlineData("")]
    [InlineData("Ctrl+")]
    [InlineData("Hyper+S")]
    [InlineData("F25")]
    [InlineData("Banana")]
    [InlineData("Alt+Alt")]
    [InlineData("Ctrl+Control+S")]
    [InlineData("Shift+Ctrl+Shift")]
    [InlineData("S+Ctrl")]
    public void Refuses_unknown_chords(string input) =>
        Assert.Equal(RpcErrors.InvalidParams, Assert.Throws<RpcException>(() => KeyChord.Parse(input)).Code);

    [Theory]
    [InlineData("Ctrl+Shift", "Shift+Ctrl")]
    [InlineData("Shift+Control", "ctrl+SHIFT")]
    [InlineData("Alt", "alt")]
    [InlineData("Ctrl+Alt+Delete", "Alt+Control+Del")]
    public void Every_spelling_of_a_chord_is_gated_alike(string gated, string requested)
    {
        var p = RunnerPolicy.Parse($$"""{ "gatedKeys": [{{System.Text.Json.JsonSerializer.Serialize(gated)}}] }""");
        Assert.True(p.IsGatedKey(KeyChord.Parse(requested)));
        Assert.Equal(KeyChord.Parse(gated), KeyChord.Parse(requested));
    }

    [Fact]
    public void A_policy_with_an_unparseable_gated_key_does_not_load() =>
        Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => RunnerPolicy.Parse("""{ "gatedKeys": ["Alt+Alt"] }"""));
}

public class LanguageWordsTests
{
    // ---- Words: the write and destructive words are the engine's language-words.json, embedded. ----

    private static string RepoFile(params string[] parts)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "engine", "src", "policy", "language-words.json"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(parts.Prepend(dir!.FullName).ToArray());
    }

    private static System.Text.Json.JsonDocument Json(params string[] parts) => System.Text.Json.JsonDocument.Parse(File.ReadAllText(RepoFile(parts)));

    [Fact]
    public void A_languages_key_is_refused_like_any_unknown_key() =>
        Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => RunnerPolicy.Parse("""{ "languages": ["de"] }"""));

    [Fact]
    public void The_word_lists_are_the_engines_file()
    {
        // The runner embeds the engine's file at build: a copy that drifts from it fails here.
        var onDisk = File.ReadAllBytes(RepoFile("packages", "engine", "src", "policy", "language-words.json"));
        using var embedded = typeof(LanguageWords).Assembly.GetManifestResourceStream(LanguageWords.ResourceName)!;
        using var bytes = new MemoryStream();
        embedded.CopyTo(bytes);
        Assert.Equal(onDisk, bytes.ToArray());
    }

    [Fact]
    public void Every_entry_of_every_list_matches_itself()
    {
        var wrong = new List<string>();
        foreach (var (code, l) in LanguageWords.Lists())
        {
            foreach (var w in l.Write.Concat(l.WriteWhole)) if (!WriteWords.Has(w)) wrong.Add($"{code} write {w}");
            foreach (var w in l.Destructive) if (!DestructiveWords.Has(w)) wrong.Add($"{code} destructive {w}");
        }
        Assert.Empty(wrong);
        Assert.Equal(LanguageWords.All, LanguageWords.Lists().Keys.ToList());
    }

    [Fact]
    public void Every_word_of_the_pinned_inventory_is_still_in_the_file()
    {
        // packages/engine/test/fixtures/language-words-inventory.json: deleting a word needs a deliberate edit there.
        using var inventory = Json("packages", "engine", "test", "fixtures", "language-words-inventory.json");
        var have = LanguageWords.Lists();
        var missing = new List<string>();
        foreach (var l in inventory.RootElement.GetProperty("languages").EnumerateObject())
        {
            var h = have[l.Name];
            var lists = new Dictionary<string, string[]> { ["write"] = h.Write, ["writeWhole"] = h.WriteWhole, ["destructive"] = h.Destructive, ["destructiveWhole"] = h.DestructiveWhole, ["contextAfter"] = h.ContextAfter };
            foreach (var list in l.Value.EnumerateObject())
                foreach (var w in list.Value.EnumerateArray())
                    if (!lists[list.Name].Contains(w.GetString()!)) missing.Add($"{l.Name}.{list.Name}: {w}");
        }
        Assert.Empty(missing);
    }

    [Fact]
    public void Words_read_as_the_engine_reads_them_the_shared_cases()
    {
        // packages/engine/test/fixtures/language-words.json: the engine's policy test runs the same cases, so a word one
        // side reads as a write and the other does not fails on both. Every mismatch is listed, not only the first.
        using var doc = Json("packages", "engine", "test", "fixtures", "language-words.json");
        var wrong = new List<string>();
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var text = c.GetProperty("text").GetString()!;
            var write = WriteWords.Has(text);
            var destructive = DestructiveWords.Has(text);
            if (write != c.GetProperty("write").GetBoolean() || destructive != c.GetProperty("destructive").GetBoolean())
                wrong.Add($"{text}: write {write} (want {c.GetProperty("write")}), destructive {destructive} (want {c.GetProperty("destructive")})");
        }
        foreach (var c in doc.RootElement.GetProperty("windowCases").EnumerateArray())
        {
            var text = c.GetProperty("text").GetString()!;
            if (WriteWords.Has(text, running: true) != c.GetProperty("write").GetBoolean()) wrong.Add($"window text {text}: want {c.GetProperty("write")}");
        }
        foreach (var t in doc.RootElement.GetProperty("windowKnownMisses").EnumerateArray().Select(e => e.GetString()!))
            if (WriteWords.Has(t, running: true)) wrong.Add($"known miss {t} is read as a write now: move it to windowCases");
        Assert.Empty(wrong);
        var labels = doc.RootElement.GetProperty("japaneseLabels");
        var all = labels.GetProperty("labels").EnumerateArray().Select(e => e.GetString()!).ToList();
        Assert.Equal(50, all.Count);
        Assert.Equal(labels.GetProperty("matchAsName").EnumerateArray().Select(e => e.GetString()), all.Where(t => WriteWords.Has(t)));
        Assert.Equal(labels.GetProperty("matchInRunningText").EnumerateArray().Select(e => e.GetString()), all.Where(t => WriteWords.Has(t, running: true)));
    }

    [Fact]
    public void Speichern_is_a_write_and_a_longer_word_that_contains_a_write_word_is_not()
    {
        Assert.True(WriteWords.Has("Speichern"));
        Assert.True(WriteWords.Has("btnSpeichern"));
        Assert.True(WriteWords.Has("Loeschen"));
        Assert.True(WriteWords.Has("ABSCHLIESSEN"));
        Assert.False(WriteWords.Has("Gespeichert"));
        Assert.False(WriteWords.Has("Speicherort"));
        Assert.False(WriteWords.Has("Postfach"));
        // A letter of another script next to an English word is no boundary breaker (as the old rule read it).
        Assert.True(WriteWords.Has("OK\u30dc\u30bf\u30f3"));
        Assert.True(WriteWords.Has("Save\u00df"));
        // Japanese: a substring, with the voicing marks kept: ホスト (host) is not ポスト (post); はい is the whole text only.
        Assert.True(WriteWords.Has("\u4e00\u62ec\u524a\u9664"));
        Assert.True(WriteWords.Has("\uff8e\uff9f\uff7d\uff84"));
        Assert.False(WriteWords.Has("\u30db\u30b9\u30c8"));
        Assert.True(WriteWords.Has("\u306f\u3044(Y)"));
        Assert.False(WriteWords.Has("\u306f\u3044\u308b"));
    }

    [Fact]
    public void Names_the_matched_word_and_its_text_cut_to_a_safe_length()
    {
        Assert.Equal("(\"buchen\" in \"Beleg buchen\")", LanguageWords.Quote(WriteWords.Find("Beleg buchen")!, "Beleg buchen"));
        Assert.Equal($"(\"x\" in \"a'b{new string('y', 37)}\u2026\")", LanguageWords.Quote("x", $"a\"b{new string('y', 60)}\u0007"));
        Assert.Equal("se d\u00e9connecter", DestructiveWords.Find("Se d\u00e9connecter"));
    }

    [Fact]
    public void Fails_closed_on_a_character_its_tables_do_not_know()
    {
        // U+0378 is unassigned in every Unicode version: the runner reads the text as a write and as destructive. (The engine's
        // tables are newer, so on a character added after .NET 8's tables the two sides differ in this direction only.)
        Assert.True(WriteWords.Has("Sa\u0378ve"));
        Assert.True(DestructiveWords.Has("Next\u0378"));
        Assert.Equal(LanguageWords.UnknownCharacter, WriteWords.Find("x\u0378"));
        Assert.False(WriteWords.Has("Next"));
    }

    [Fact]
    public void Hidden_characters_mixed_case_and_spaced_letters_do_not_hide_a_word()
    {
        foreach (var t in new[] { "Sa\u200eve", "Sa\u202eve", "Sav\u2064e", "S\u180eave", "Sa\u3164ve", "Sav\u2800e", "SaVe", "DeLete", "Subm\u0131t", "Spe\u0131chern", "S a v e", "S.a.v.e", "S-a-v-e", "Sa&ve", "Spei&chern", "\u524a\ufe00\u9664", "\u524a\u0301\u9664", "\u524a\u3000\u9664", "\u4fdd \u5b58" })
            Assert.True(WriteWords.Has(t) || DestructiveWords.Has(t), t);
    }

    [Fact]
    public void A_broken_word_file_is_refused_naming_the_file_and_the_key()
    {
        using var good = Json("packages", "engine", "src", "policy", "language-words.json");
        string Broken(Action<System.Text.Json.Nodes.JsonObject> edit)
        {
            var node = System.Text.Json.Nodes.JsonNode.Parse(good.RootElement.GetRawText())!.AsObject();
            edit(node);
            using var doc = System.Text.Json.JsonDocument.Parse(node.ToJsonString());
            try { LanguageWords.BuildForTest(doc.RootElement, "words.json"); }
            catch (InvalidOperationException e) { return e.Message; }
            return "no error";
        }
        System.Text.Json.Nodes.JsonObject Lang(System.Text.Json.Nodes.JsonObject n, string code) => n["languages"]!.AsObject()[code]!.AsObject();
        System.Text.Json.Nodes.JsonObject Settings(System.Text.Json.Nodes.JsonObject n) => n["settings"]!.AsObject();
        Assert.Equal("no error", Broken(_ => { }));
        Assert.Equal("words.json: languages.ja.match must be \"word\" or \"substring\"", Broken(n => Lang(n, "ja")["match"] = "substrng"));
        Assert.Equal("words.json: languages.fr is missing", Broken(n => n["languages"]!.AsObject().Remove("fr")));
        Assert.Equal("words.json: languages.de.write must be a list of strings", Broken(n => Lang(n, "de")["write"] = "speichern"));
        Assert.Equal("words.json: languages.es.destructive[3] must be a non-empty string without white space at its ends", Broken(n => Lang(n, "es")["destructive"]!.AsArray()[3] = ""));
        Assert.Equal("words.json: languages.en.write[0] must be a non-empty string without white space at its ends", Broken(n => Lang(n, "en")["write"]!.AsArray()[0] = 7));
        Assert.Equal("words.json: languages.en.destructiveWhole must be a list of strings", Broken(n => Lang(n, "en").Remove("destructiveWhole")));
        Assert.StartsWith("words.json: languages.de.write: \"\u0142\u00f3d\u017a\" has a character that does not fold", Broken(n => Lang(n, "de")["write"]!.AsArray().Add("\u0142\u00f3d\u017a")));
        // Unknown keys: an extra language, a misspelled contextAfter, an extra top-level or setting key.
        Assert.Equal("words.json: languages.it is not a known language", Broken(n => n["languages"]!.AsObject()["it"] = Lang(n, "fr").DeepClone()));
        Assert.Equal("words.json: languages.ja.contextAftre is not a known key", Broken(n => { var l = Lang(n, "ja"); l["contextAftre"] = l["contextAfter"]!.DeepClone(); l.Remove("contextAfter"); }));
        Assert.Equal("words.json: \"languagess\" is not a known key", Broken(n => n["languagess"] = new System.Text.Json.Nodes.JsonObject()));
        Assert.Equal("words.json: settings.maxNameLenght is not a known key", Broken(n => Settings(n)["maxNameLenght"] = 5));
        // contextAfter is required for a substring language.
        Assert.Equal("words.json: languages.ja.contextAfter is required for \"substring\"", Broken(n => Lang(n, "ja").Remove("contextAfter")));
        // White space at the ends of an entry (U+0085 too), an entry with no letter or digit, an entry that folds to nothing.
        Assert.Equal("words.json: languages.en.write[0] must be a non-empty string without white space at its ends", Broken(n => Lang(n, "en")["write"]!.AsArray()[0] = "save "));
        Assert.Equal("words.json: languages.ja.write[1] must be a non-empty string without white space at its ends", Broken(n => Lang(n, "ja")["write"]!.AsArray()[1] = "\u0085"));
        Assert.Equal("words.json: languages.en.write: \"'\" has no letter or digit", Broken(n => Lang(n, "en")["write"]!.AsArray().Add("'")));
        Assert.Equal("words.json: languages.ja.write: \"\u30fb\u30fb\" has no letter or digit", Broken(n => Lang(n, "ja")["write"]!.AsArray().Add("\u30fb\u30fb")));
        Assert.Matches("^words\\.json: languages\\.de\\.write: \".*\" is empty after folding$", Broken(n => Lang(n, "de")["write"]!.AsArray().Add("\u200b")));
        Assert.Matches("^words\\.json: languages\\.ja\\.contextAfter: \".*\" is empty after folding$", Broken(n => Lang(n, "ja")["contextAfter"]!.AsArray().Add("\u200b")));
        // The length limits.
        Assert.Equal("words.json: \"settings\" is missing", Broken(n => n.Remove("settings")));
        Assert.Equal("words.json: settings.maxNameLength must be a whole number from 1 to 1000000", Broken(n => Settings(n)["maxNameLength"] = 0));
        Assert.Equal("words.json: settings.maxWindowTextLength must be a whole number from 1 to 1000000", Broken(n => Settings(n)["maxWindowTextLength"] = "big"));
    }

    [Fact]
    public void A_policy_loads_the_word_file_at_start() => Assert.Empty(RunnerPolicy.Parse("{}").AllowedApps);

    [Fact]
    public void A_broken_word_file_stops_the_policy_and_the_message_names_the_word_file()
    {
        // RunnerPolicy.Parse reads the word file first: take the call out and this fails.
        var e = Assert.Throws<RunnerPolicy.InvalidPolicyException>(() =>
            RunnerPolicy.Parse("{}", "C:\\ProgramData\\policy.json", () => throw new InvalidOperationException("language-words.json: languages.de.write[3] must be a non-empty string")));
        Assert.Equal("language-words.json: languages.de.write[3] must be a non-empty string", e.Message);
    }

    [Fact]
    public void The_length_limits_are_the_files_and_a_text_over_them_reads_as_a_write_and_as_destructive_without_being_read()
    {
        var (name, window) = LanguageWords.Limits();
        Assert.Equal((1024, 16384), (name, window));
        var atLimit = new string('x', name);
        Assert.Null(WriteWords.Find(atLimit));
        Assert.Null(DestructiveWords.Find(atLimit));
        Assert.Equal(LanguageWords.TooLong, WriteWords.Find(atLimit + "x"));
        Assert.Equal(LanguageWords.TooLong, DestructiveWords.Find(atLimit + "x"));
        // A window's title or one static text may be longer.
        Assert.Null(WriteWords.Find(atLimit + "x", running: true));
        Assert.Null(WriteWords.Find(new string('x', window), running: true));
        Assert.Equal(LanguageWords.TooLong, WriteWords.Find(new string('x', window + 1), running: true));
        // The refusal says so and does not quote the text.
        Assert.Equal($"(its name is too long to read ({name + 1} characters))", LanguageWords.Quote(LanguageWords.TooLong, atLimit + "x"));
        // Raw UTF-16 units: an astral character counts as two.
        Assert.Equal(LanguageWords.TooLong, WriteWords.Find(new string('x', name - 1) + "\U0001F600"));
    }

    [Fact]
    public void The_hostile_shapes_at_the_largest_accepted_length_are_read_within_a_CPU_time_ceiling()
    {
        var (name, window) = LanguageWords.Limits();
        foreach (var (n, running, ceilingMs) in new[] { (name, false, 1000), (window, true, 6000) })
        {
            var shapes = new Dictionary<string, string>
            {
                ["a!..!a"] = "a" + new string('!', n - 2) + "a",
                ["\u4fdd!..!\u4fdd"] = "\u4fdd" + new string('!', n - 2) + "\u4fdd",
                ["U+0085 repeated"] = new string('\u0085', n),
                ["aB repeated"] = string.Concat(Enumerable.Repeat("aB", n / 2)),
                ["U+FDFA repeated"] = string.Concat(Enumerable.Repeat("\ufdfa", n)).Substring(0, n),
                ["spaced letters"] = string.Concat(Enumerable.Repeat("a ", n / 2)),
                ["spaces then (y)"] = new string(' ', n - 3) + "(y)",
            };
            foreach (var (shape, text) in shapes)
            {
                var t = text.Length > n ? text[..n] : text;
                var before = System.Diagnostics.Process.GetCurrentProcess().TotalProcessorTime;
                LanguageWords.FindWrite(t, running);
                LanguageWords.FindDestructive(t);
                var spent = (System.Diagnostics.Process.GetCurrentProcess().TotalProcessorTime - before).TotalMilliseconds;
                Assert.True(spent < ceilingMs, $"{shape} at {n}: {spent} ms");
            }
        }
    }

    [Fact]
    public void A_bidirectional_override_and_an_unassigned_code_point_read_as_a_write_and_as_destructive_but_marks_and_isolates_do_not()
    {
        foreach (var t in new[] { "Sa\U000E0080ve", "Sa\u2065ve", "\u202eevas", "x\u202dy", "x\u0378" })
        {
            Assert.Equal(LanguageWords.UnknownCharacter, WriteWords.Find(t));
            Assert.Equal(LanguageWords.UnknownCharacter, DestructiveWords.Find(t));
        }
        Assert.Equal("save", WriteWords.Find("Sa\u200eve"));
        Assert.Equal("save", WriteWords.Find("Sa\u2066ve"));
    }

    [Fact]
    public void U_0085_is_white_space()
    {
        Assert.Null(WriteWords.Find("Sa\u0085ve"));
        Assert.Equal("save", WriteWords.Find("Save\u0085"));
        Assert.Equal("save", WriteWords.Find("\u0085Save\u0085(S)"));
        Assert.Equal("ja", WriteWords.Find("Ja\u0085"));
    }
}
