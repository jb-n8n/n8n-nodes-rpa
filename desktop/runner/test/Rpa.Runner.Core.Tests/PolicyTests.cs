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
}

public class ProcessAncestryTests
{
    private sealed class Scripted : Rpa.Runner.Core.Ui.SystemProcessHost
    {
        public Dictionary<int, (int Parent, DateTime Start)> Table { get; } = [];
        public override int? GetParentPid(int pid) => Table.TryGetValue(pid, out var t) ? t.Parent : null;
        protected override DateTime? GetStartTime(int pid) => Table.TryGetValue(pid, out var t) ? t.Start : null;
    }

    [Fact]
    public void A_parent_link_counts_only_when_the_parent_started_first()
    {
        var t0 = new DateTime(2026, 10, 29, 10, 0, 0, DateTimeKind.Utc);
        var h = new Scripted();
        h.Table[100] = (1, t0);                        // launched
        h.Table[200] = (100, t0.AddSeconds(5));        // its real child
        h.Table[300] = (200, t0.AddSeconds(6));        // grandchild
        h.Table[400] = (500, t0.AddSeconds(1));        // claims parent 500 ...
        h.Table[500] = (100, t0.AddSeconds(9));        // ... which is a reused id that started later
        Assert.True(h.IsDescendantOf(200, [100]));
        Assert.True(h.IsDescendantOf(300, [100]));
        Assert.False(h.IsDescendantOf(400, [100]));
        Assert.False(h.IsDescendantOf(100, [200]));
    }

    [Fact]
    public void Real_processes_on_this_machine()
    {
        if (!OperatingSystem.IsLinux()) return;
        var h = new Rpa.Runner.Core.Ui.SystemProcessHost();
        var me = Environment.ProcessId;
        var parent = h.GetParentPid(me)!.Value;
        Assert.True(h.IsDescendantOf(me, [parent]));
        Assert.False(h.IsDescendantOf(parent, [me]));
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

    // ---- Languages: the write and destructive words are the engine's language-words.json, embedded. ----

    private static string RepoFile(params string[] parts)
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "packages", "engine", "src", "policy", "language-words.json"))) dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(parts.Prepend(dir!.FullName).ToArray());
    }

    [Fact]
    public void Languages_default_to_all_five_and_English_is_always_on()
    {
        Assert.Equal(new[] { "en", "de", "fr", "es", "ja" }, RunnerPolicy.Parse("{}").Languages);
        Assert.Equal(new[] { "en", "de", "fr", "es", "ja" }, new RunnerPolicy().Languages);
        Assert.Equal(new[] { "en", "de", "fr", "es", "ja" }, RunnerPolicy.Parse("""{ "languages": [] }""").Languages);
        Assert.Equal(new[] { "en", "de" }, RunnerPolicy.Parse("""{ "languages": ["de"] }""").Languages);
        Assert.Equal(new[] { "en", "de", "ja" }, RunnerPolicy.Parse("""{ "languages": ["JA", "de-DE", "en"] }""").Languages);
    }

    [Theory]
    [InlineData("""{ "languages": ["xx"] }""")]
    [InlineData("""{ "languages": ["de", "klingon"] }""")]
    [InlineData("""{ "languages": [""] }""")]
    [InlineData("""{ "language": ["de"] }""")]
    public void Refuses_a_language_that_is_not_one_of_the_five(string json) =>
        Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => RunnerPolicy.Parse(json));

    [Fact]
    public void An_unusable_setting_resolves_to_all_five_never_fewer()
    {
        Assert.Equal(LanguageWords.All, LanguageWords.Resolve(null));
        Assert.Equal(LanguageWords.All, LanguageWords.Resolve(["xx"]));
        Assert.Equal(LanguageWords.All, LanguageWords.Resolve(["de", null]));
        Assert.Equal(new[] { "en" }, LanguageWords.Resolve(["en"]));
    }

    [Fact]
    public void The_policy_file_keeps_the_languages_through_a_policy_change_and_a_change_cannot_set_them()
    {
        var current = """{ "languages": ["de"] }""";
        var result = PolicyChange.Apply(current, """{ "clipboardRead": true }""");
        Assert.Equal(new[] { "en", "de" }, RunnerPolicy.Parse(result.Json).Languages);
        Assert.Equal(LanguageWords.All, RunnerPolicy.Parse(PolicyChange.Apply("{}", """{ "clipboardRead": true }""").Json).Languages);
        Assert.Throws<RunnerPolicy.InvalidPolicyException>(() => PolicyChange.Apply("{}", """{ "languages": ["en"] }"""));
    }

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
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(RepoFile("packages", "engine", "src", "policy", "language-words.json")));
        var languages = doc.RootElement.GetProperty("languages");
        Assert.Equal(LanguageWords.All, languages.EnumerateObject().Select(l => l.Name).ToList());
        foreach (var l in languages.EnumerateObject())
        {
            IReadOnlyList<string> only = [l.Name];
            foreach (var w in l.Value.GetProperty("write").EnumerateArray()) Assert.True(LanguageWords.HasWrite(w.GetString(), only), $"{l.Name} write {w}");
            foreach (var w in l.Value.GetProperty("writeWhole").EnumerateArray()) Assert.True(LanguageWords.HasWrite(w.GetString(), only), $"{l.Name} writeWhole {w}");
            foreach (var w in l.Value.GetProperty("destructive").EnumerateArray()) Assert.True(LanguageWords.HasDestructive(w.GetString(), only), $"{l.Name} destructive {w}");
        }
    }

    [Fact]
    public void Words_read_as_the_engine_reads_them_the_shared_cases()
    {
        // packages/engine/test/fixtures/language-words.json: the engine's policy test runs the same cases, so a word one
        // side reads as a write and the other does not fails on both.
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(RepoFile("packages", "engine", "test", "fixtures", "language-words.json")));
        foreach (var c in doc.RootElement.GetProperty("cases").EnumerateArray())
        {
            var text = c.GetProperty("text").GetString()!;
            IReadOnlyList<string> languages = LanguageWords.Resolve(c.TryGetProperty("languages", out var l) ? l.EnumerateArray().Select(e => e.GetString()) : null);
            Assert.True(c.GetProperty("write").GetBoolean() == WriteWords.Has(text, languages), $"write: {text} [{string.Join(',', languages)}]");
            Assert.True(c.GetProperty("destructive").GetBoolean() == DestructiveWords.Has(text, languages), $"destructive: {text} [{string.Join(',', languages)}]");
        }
        foreach (var s in doc.RootElement.GetProperty("languageSettings").EnumerateArray())
        {
            var setting = s.GetProperty("setting");
            IEnumerable<string?>? codes = setting.ValueKind == System.Text.Json.JsonValueKind.Array ? setting.EnumerateArray().Select(e => e.GetString()) : null;
            // A setting that is not a list (null or text) reads as no setting: all five.
            Assert.Equal(s.GetProperty("languages").EnumerateArray().Select(e => e.GetString()).ToList(), LanguageWords.Resolve(codes));
        }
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
        // Japanese: a substring, with the voicing marks kept: ホスト (host) is not ポスト (post); はい is the whole text only.
        Assert.True(WriteWords.Has("\u4e00\u62ec\u524a\u9664"));
        Assert.True(WriteWords.Has("\uff8e\uff9f\uff7d\uff84"));
        Assert.False(WriteWords.Has("\u30db\u30b9\u30c8"));
        Assert.True(WriteWords.Has("\u306f\u3044(Y)"));
        Assert.False(WriteWords.Has("\u306f\u3044\u308b"));
        // Narrowed to French (English stays): German is no longer read.
        Assert.False(WriteWords.Has("Speichern", LanguageWords.Resolve(["fr"])));
        Assert.True(WriteWords.Has("Save", LanguageWords.Resolve(["fr"])));
    }
}
