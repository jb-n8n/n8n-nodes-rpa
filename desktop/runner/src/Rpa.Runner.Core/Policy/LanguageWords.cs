using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Rpa.Runner.Core.Policy;

/// <summary>
/// The write and destructive words per language (English, German, French, Spanish, Japanese): <c>language-words.json</c>,
/// the engine's file (packages/engine/src/policy/language-words.json, read by policy/language-words.ts), embedded at build
/// so the engine, the runner and the recorder read one source. The file's <c>about</c> text is the full description of the
/// matching rules; this class follows it, step for step as the engine does. All five languages are always read.
/// <para>
/// One allowed difference from the engine: its Unicode tables are newer than .NET's, so a text with a character this
/// runtime reports as unassigned reads as a write and as destructive here (fail closed, <see cref="UnknownCharacter"/>).
/// </para>
/// <para>
/// The file is checked when the policy loads (<see cref="EnsureLoaded"/>), so a typo stops the runner at start.
/// </para>
/// </summary>
public static class LanguageWords
{
    public const string ResourceName = "language-words.json";

    /// <summary>The languages the file has, in its order.</summary>
    public static readonly IReadOnlyList<string> All = ["en", "de", "fr", "es", "ja"];

    /// <summary>The word shown when a text has a character the runner's Unicode tables do not know.</summary>
    public const string UnknownCharacter = "a character the runner does not know";

    private const string WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";
    private const string Edge = "\\x00-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f\\u00a0-\\u00bf\\u2000-\\u206f\\u3000-\\u303f\\u30fb";

    private static readonly Regex EdgeChar = new($"[{Edge}]", RegexOptions.CultureInvariant);
    private static readonly Regex EdgeRun = new($"^[{Edge}]+|[{Edge}]+\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Accelerator = new($"[{WS}]*\\([a-z]\\)[{WS}]*\\z", RegexOptions.CultureInvariant);
    private static readonly Regex EdgeAscii = new("^[^a-z0-9]+|[^a-z0-9]+\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Singles = new("(?<![a-z0-9])[a-z](?: [a-z])+(?![a-z0-9])", RegexOptions.CultureInvariant);
    private static readonly Regex BetweenJapanese = new($"(?<=[^\\x00-\\x7f])[{WS}]+(?=[^\\x00-\\x7f])", RegexOptions.CultureInvariant);
    private static readonly Regex Spaces = new($"[{WS}]+", RegexOptions.CultureInvariant);
    private static readonly Regex PlainSeparators = new("[_.\\-‐-―]+", RegexOptions.CultureInvariant);

    private sealed record Entry(bool Substring, string[] Write, string[] WriteWhole, string[] Destructive, string[] DestructiveWhole, string[] ContextAfter);

    private sealed record Tables(Regex? Latin, Dictionary<string, string> Shown, Dictionary<string, string> LatinWhole,
        List<string> Kana, Dictionary<string, string> KanaWhole, List<string> After);

    private sealed record Loaded(IReadOnlyDictionary<string, Entry> Lists, Tables Write, Tables Destructive);

    private static readonly Lazy<Loaded> Data = new(Load);

    /// <summary>Reads and checks the word file; throws <see cref="InvalidOperationException"/> naming the file and the key.</summary>
    public static void EnsureLoaded() => _ = Data.Value;

    /// <summary>The lists as the file holds them (language to the write, writeWhole, destructive, destructiveWhole and
    /// contextAfter entries), for tests.</summary>
    internal static IReadOnlyDictionary<string, (bool Substring, string[] Write, string[] WriteWhole, string[] Destructive, string[] DestructiveWhole, string[] ContextAfter)> Lists() =>
        Data.Value.Lists.ToDictionary(l => l.Key, l => (l.Value.Substring, l.Value.Write, l.Value.WriteWhole, l.Value.Destructive, l.Value.DestructiveWhole, l.Value.ContextAfter));

    private static Loaded Load()
    {
        using var stream = typeof(LanguageWords).Assembly.GetManifestResourceStream(ResourceName)
                           ?? throw new InvalidOperationException($"{ResourceName} is not embedded in the runner");
        using var doc = JsonDocument.Parse(stream);
        return Build(doc.RootElement, ResourceName);
    }

    private static readonly JsonSerializerOptions Relaxed = new() { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static string Quoted(string s) => JsonSerializer.Serialize(s, Relaxed);

    internal static string Bad(string file, string key, string what) => $"{file}: {key} {what}";

    private static string[] Strings(string file, string key, JsonElement parent, string name, bool optional = false)
    {
        if (!parent.TryGetProperty(name, out var v))
        {
            if (optional) return [];
            throw new InvalidOperationException(Bad(file, key + "." + name, "must be a list of strings"));
        }
        if (v.ValueKind != JsonValueKind.Array) throw new InvalidOperationException(Bad(file, key + "." + name, "must be a list of strings"));
        var list = new List<string>();
        var i = 0;
        foreach (var e in v.EnumerateArray())
        {
            if (e.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(e.GetString()))
                throw new InvalidOperationException(Bad(file, $"{key}.{name}[{i}]", "must be a non-empty string"));
            list.Add(e.GetString()!);
            i++;
        }
        return [.. list];
    }

    /// <summary>Builds the tables from a parsed word file (also used by tests with a broken file).</summary>
    internal static object BuildForTest(JsonElement root, string file) => Build(root, file);

    private static Loaded Build(JsonElement root, string file)
    {
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("languages", out var langs) || langs.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException(Bad(file, "\"languages\"", "is missing"));
        var lists = new Dictionary<string, Entry>();
        foreach (var code in All)
        {
            if (!langs.TryGetProperty(code, out var l) || l.ValueKind != JsonValueKind.Object)
                throw new InvalidOperationException(Bad(file, $"languages.{code}", "is missing"));
            var key = $"languages.{code}";
            var match = l.TryGetProperty("match", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() : null;
            if (match is not ("word" or "substring")) throw new InvalidOperationException(Bad(file, key + ".match", "must be \"word\" or \"substring\""));
            lists[code] = new Entry(match == "substring", Strings(file, key, l, "write"), Strings(file, key, l, "writeWhole"),
                Strings(file, key, l, "destructive"), Strings(file, key, l, "destructiveWhole"), Strings(file, key, l, "contextAfter", optional: true));
        }
        return new Loaded(lists, Compile(lists, destructive: false, file), Compile(lists, destructive: true, file));
    }

    // ---- Reading a text ----

    private static string Prepare(string s) => s.Replace("&", "").Replace('‘', '\'').Replace('’', '\'').Replace('ʼ', '\'');

    private static string Ss(string s) => s.Replace("ß", "ss", StringComparison.Ordinal);

    /// <summary>Latin text, camelCase split (SaVe is <c>sa ve</c>): the denylist's fold, lower case, the German sharp s as ss.</summary>
    private static string LatinSplit(string s, bool sharpS = true)
    {
        var t = DestructiveWords.Normalize(WriteWords.SplitWords(Prepare(s)));
        return sharpS ? Ss(t) : t;
    }

    /// <summary>Latin text with the case left alone (SaVe is <c>save</c>).</summary>
    private static string LatinPlain(string s) =>
        Ss(DestructiveWords.CollapseSpaces(PlainSeparators.Replace(DestructiveWords.Fold(Prepare(s)), " ")).ToLowerInvariant());

    private static string JoinSingles(string s) => Singles.Replace(s, m => m.Value.Replace(" ", ""));

    private static string BareLatin(string s) => EdgeAscii.Replace(Accelerator.Replace(s, ""), "");

    private static string[] KanaViews(string s)
    {
        var (tight, loose) = KanaPair(s);
        return tight == loose ? [tight] : [tight, loose];
    }

    private static string KanaView(string s) => KanaPair(s).Item1;

    private static (string, string) KanaPair(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var r in s.Replace("&", "").EnumerateRunes())
            if (!DestructiveWords.IsInvisible(r)) sb.Append(r.ToString());
        string nfkc;
        try { nfkc = sb.ToString().Normalize(NormalizationForm.FormKC); }
        catch (ArgumentException) { nfkc = sb.ToString(); }
        var kept = new StringBuilder(nfkc.Length);
        foreach (var r in nfkc.EnumerateRunes())
        {
            var cat = Rune.GetUnicodeCategory(r);
            var mark = cat is System.Globalization.UnicodeCategory.NonSpacingMark or System.Globalization.UnicodeCategory.SpacingCombiningMark or System.Globalization.UnicodeCategory.EnclosingMark;
            if (!mark || r.Value is 0x3099 or 0x309A) kept.Append(r.ToString());
        }
        var k = kept.ToString();
        return (Spaces.Replace(BetweenJapanese.Replace(k, ""), " ").ToLowerInvariant(), Spaces.Replace(k, " ").ToLowerInvariant());
    }

    private static string BareKana(string s) => EdgeRun.Replace(Accelerator.Replace(s, ""), "");

    private static string Transliterate(string s) => s.Replace("ä", "ae").Replace("ö", "oe").Replace("ü", "ue")
        .Replace("Ä", "Ae").Replace("Ö", "Oe").Replace("Ü", "Ue").Replace("ß", "ss");

    /// <summary>An entry as it is matched, plus its ae/oe/ue spelling when it has an umlaut.</summary>
    private static IEnumerable<string> Forms(string entry, bool latin)
    {
        if (!latin) { yield return KanaView(entry); yield break; }
        yield return LatinSplit(entry);
        if (entry.IndexOfAny(['ä', 'ö', 'ü', 'Ä', 'Ö', 'Ü', 'ß']) >= 0) yield return LatinSplit(Transliterate(entry));
    }

    private static Tables Compile(Dictionary<string, Entry> lists, bool destructive, string file)
    {
        var shown = new Dictionary<string, string>();
        var latinWords = new HashSet<string>();
        var latinWhole = new Dictionary<string, string>();
        var kana = new List<string>();
        var kanaWhole = new Dictionary<string, string>();
        var after = new List<string>();
        var kind = destructive ? "destructive" : "write";
        foreach (var code in All)
        {
            var e = lists[code];
            var latin = !e.Substring;
            void Add(string entry, string key, bool whole)
            {
                foreach (var f in Forms(entry, latin))
                {
                    if (f.Length == 0) throw new InvalidOperationException(Bad(file, $"languages.{code}.{key}:", $"{Quoted(entry)} is empty after folding"));
                    if (latin && !Regex.IsMatch(f, "^[a-z0-9' ]+$"))
                        throw new InvalidOperationException(Bad(file, $"languages.{code}.{key}:", $"{Quoted(entry)} has a character that does not fold to a-z, 0-9 or an apostrophe"));
                    if (whole) (latin ? latinWhole : kanaWhole).TryAdd(f, entry);
                    else if (latin) { latinWords.Add(f); shown.TryAdd(f, entry); }
                    else { kana.Add(f); shown.TryAdd(f, entry); }
                }
            }
            foreach (var w in destructive ? e.Destructive : e.Write) Add(w, kind, false);
            foreach (var w in destructive ? e.DestructiveWhole : e.WriteWhole) Add(w, kind + "Whole", true);
            if (!latin)
                foreach (var c in e.ContextAfter)
                {
                    var f = KanaView(c);
                    if (f.Length == 0) throw new InvalidOperationException(Bad(file, $"languages.{code}.contextAfter:", $"{Quoted(c)} is empty after folding"));
                    after.Add(f);
                }
        }
        // A digit next to a destructive word does not stop it (btnDelete2), as the browser's list reads it; next to a write word it does.
        var edge = destructive ? "a-z" : "a-z0-9";
        var alt = string.Join('|', latinWords.OrderByDescending(w => w.Length).Select(Regex.Escape));
        var regex = alt.Length == 0 ? null : new Regex($"(?<![{edge}])({alt})(?![{edge}])", RegexOptions.CultureInvariant);
        return new Tables(regex, shown, latinWhole, kana, kanaWhole, after);
    }

    private static bool ActionAfter(string kana, int end, List<string> after) =>
        end >= kana.Length || EdgeChar.IsMatch(kana.Substring(end, 1)) || after.Any(c => string.CompareOrdinal(kana, end, c, 0, c.Length) == 0);

    private static bool HasUnknownCharacter(string text)
    {
        foreach (var r in text.EnumerateRunes())
            if (Rune.GetUnicodeCategory(r) == System.Globalization.UnicodeCategory.OtherNotAssigned) return true;
        return false;
    }

    private static string? Find(string? text, bool destructive, bool running)
    {
        if (string.IsNullOrEmpty(text)) return null;
        if (HasUnknownCharacter(text)) return UnknownCharacter;
        var t = destructive ? Data.Value.Destructive : Data.Value.Write;
        var plain = LatinPlain(text);
        var views = new[] { LatinSplit(text), plain, JoinSingles(plain), LatinSplit(text, false) };
        if (t.Latin is not null)
            foreach (var v in views)
            {
                var m = t.Latin.Match(v);
                if (m.Success) return t.Shown[m.Groups[1].Value];
            }
        foreach (var v in views.Take(2))
            if (t.LatinWhole.TryGetValue(BareLatin(v), out var whole)) return whole;
        foreach (var kana in KanaViews(text))
        {
            foreach (var w in t.Kana)
                for (var i = kana.IndexOf(w, StringComparison.Ordinal); i >= 0; i = kana.IndexOf(w, i + 1, StringComparison.Ordinal))
                    if (!running || ActionAfter(kana, i + w.Length, t.After)) return t.Shown[w];
            if (t.KanaWhole.TryGetValue(BareKana(kana), out var k)) return k;
        }
        return null;
    }

    /// <summary>The write word a control's text has (the entry as the file spells it), or null. <paramref name="running"/>:
    /// the text is a window's title or static text, where a Japanese word counts only used as an action.</summary>
    public static string? FindWrite(string? text, bool running = false) => Find(text, destructive: false, running);

    /// <summary>The destructive word a control's text has, or null.</summary>
    public static string? FindDestructive(string? text) => Find(text, destructive: true, running: false);

    public static bool HasWrite(string? text, bool running = false) => FindWrite(text, running) is not null;

    public static bool HasDestructive(string? text) => FindDestructive(text) is not null;

    /// <summary>What a refusal shows: <c>("buchen" in "Beleg buchen")</c>, the text cut to 40 characters and without control
    /// characters or double quotes.</summary>
    public static string Quote(string word, string text)
    {
        var clean = new StringBuilder();
        foreach (var r in text.EnumerateRunes())
            if (!DestructiveWords.IsInvisible(r) && !Rune.IsControl(r)) clean.Append(r.ToString());
        var runes = clean.ToString().Replace('"', '\'').EnumerateRunes().ToList();
        var shown = runes.Count > 40 ? string.Concat(runes.Take(40).Select(r => r.ToString())) + "…" : string.Concat(runes.Select(r => r.ToString()));
        return $"(\"{word}\" in \"{shown}\")";
    }
}
