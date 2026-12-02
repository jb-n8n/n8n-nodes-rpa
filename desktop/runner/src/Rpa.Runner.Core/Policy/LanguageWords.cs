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
/// This logic exists twice, here and in the engine's language-words.ts (the recorder links the runner's files). The shared
/// test fixture (test/fixtures/language-words.json), the inventory (language-words-inventory.json), invisible-ranges.json,
/// recorded-write-clicks.json and the test that compares the embedded file's bytes keep the two in step.
/// </para>
/// <para>
/// One allowed difference from the engine: its Unicode tables are newer than .NET's, so a code point the engine knows and
/// this runtime reports as unassigned reads as a write and as destructive here (fail closed, <see cref="UnknownCharacter"/>).
/// The engine fails closed on a code point its own tables do not know.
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

    /// <summary>The word shown when a text has a character that cannot be read safely (unassigned, or a bidirectional override).</summary>
    public const string UnknownCharacter = "a character that cannot be read";

    /// <summary>The word shown when a text is too long to be a label (see the file's settings).</summary>
    public const string TooLong = "its name is too long to read";

    // JavaScript's \s plus U+0085 (and U+FEFF): the white space both runtimes read, character for character.
    private const string WS = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff";

    /// <summary>The longest whole-text entry reading: a longer text is no answer word.</summary>
    private const int WholeMax = 64;

    private static readonly string[] TopKeys = ["about", "settings", "languages"];
    private static readonly string[] LanguageKeys = ["match", "write", "writeWhole", "destructive", "destructiveWhole", "contextAfter"];

    private static readonly Regex Narrow = new("[\\u00a0\\u2005-\\u200a\\u202f\\u205f]", RegexOptions.CultureInvariant);
    private static readonly Regex Singles = new("(?<![a-z0-9])[a-z](?: [a-z])+(?![a-z0-9])", RegexOptions.CultureInvariant);
    private static readonly Regex BetweenJapanese = new($"(?<=[^\\x00-\\x7f])[{WS}]+(?=[^\\x00-\\x7f])", RegexOptions.CultureInvariant);
    private static readonly Regex Spaces = new($"[{WS}]+", RegexOptions.CultureInvariant);
    private static readonly Regex PlainSeparators = new("[_.\\-\\u2010-\\u2015]+", RegexOptions.CultureInvariant);
    private static readonly Regex HyphenBetweenKatakana = new("(?<=[\\u30a0-\\u30ff])[-\\u2010\\u2212\\uff0d](?=[\\u30a0-\\u30ff])", RegexOptions.CultureInvariant);
    private static readonly Regex LetterOrDigit = new("[\\p{L}\\p{N}]", RegexOptions.CultureInvariant);

    /// <summary>Whether the character is white space as <c>WS</c> reads it.</summary>
    private static bool IsWs(char c) =>
        c is '\t' or '\n' or '\v' or '\f' or '\r' or ' ' or '\u0085' or '\u00a0' or '\u1680' or (>= '\u2000' and <= '\u200a')
            or '\u2028' or '\u2029' or '\u202f' or '\u205f' or '\u3000' or '\ufeff';

    private sealed record Entry(bool Substring, string[] Write, string[] WriteWhole, string[] Destructive, string[] DestructiveWhole, string[] ContextAfter);

    private sealed record Tables(Regex? Latin, Dictionary<string, string> Shown, Dictionary<string, string> LatinWhole,
        List<string> Kana, Dictionary<string, string> KanaWhole, List<string> After);

    private sealed record Loaded(IReadOnlyDictionary<string, Entry> Lists, int MaxNameLength, int MaxWindowTextLength, Tables Write, Tables Destructive);

    private static readonly Lazy<Loaded> Data = new(Load);

    /// <summary>Reads and checks the word file; throws <see cref="InvalidOperationException"/> naming the file and the key.</summary>
    public static void EnsureLoaded() => _ = Data.Value;

    /// <summary>The lists as the file holds them (language to the write, writeWhole, destructive, destructiveWhole and
    /// contextAfter entries), for tests.</summary>
    internal static IReadOnlyDictionary<string, (bool Substring, string[] Write, string[] WriteWhole, string[] Destructive, string[] DestructiveWhole, string[] ContextAfter)> Lists() =>
        Data.Value.Lists.ToDictionary(l => l.Key, l => (l.Value.Substring, l.Value.Write, l.Value.WriteWhole, l.Value.Destructive, l.Value.DestructiveWhole, l.Value.ContextAfter));

    /// <summary>The length limits of the file's settings (a control's name or id, a window's title or one static text), for tests.</summary>
    internal static (int MaxNameLength, int MaxWindowTextLength) Limits() => (Data.Value.MaxNameLength, Data.Value.MaxWindowTextLength);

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
            var text = e.ValueKind == JsonValueKind.String ? e.GetString()! : null;
            if (string.IsNullOrEmpty(text) || IsWs(text[0]) || IsWs(text[^1]))
                throw new InvalidOperationException(Bad(file, $"{key}.{name}[{i}]", "must be a non-empty string without white space at its ends"));
            list.Add(text);
            i++;
        }
        return [.. list];
    }

    private static int Limit(string file, JsonElement settings, string name)
    {
        if (!settings.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Number || !v.TryGetInt32(out var n) || n < 1 || n > 1_000_000)
            throw new InvalidOperationException(Bad(file, "settings." + name, "must be a whole number from 1 to 1000000"));
        return n;
    }

    /// <summary>Checks a parsed word file and builds its tables (also used by tests with a broken file); throws what the
    /// load throws.</summary>
    internal static void BuildForTest(JsonElement root, string file) => _ = Build(root, file);

    private static Loaded Build(JsonElement root, string file)
    {
        if (root.ValueKind != JsonValueKind.Object) throw new InvalidOperationException(Bad(file, "\"languages\"", "is missing"));
        foreach (var p in root.EnumerateObject())
            if (!TopKeys.Contains(p.Name)) throw new InvalidOperationException(Bad(file, $"\"{p.Name}\"", "is not a known key"));
        if (!root.TryGetProperty("languages", out var langs) || langs.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException(Bad(file, "\"languages\"", "is missing"));
        if (!root.TryGetProperty("settings", out var settings) || settings.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException(Bad(file, "\"settings\"", "is missing"));
        foreach (var p in settings.EnumerateObject())
            if (p.Name is not ("maxNameLength" or "maxWindowTextLength")) throw new InvalidOperationException(Bad(file, "settings." + p.Name, "is not a known key"));
        var maxName = Limit(file, settings, "maxNameLength");
        var maxWindow = Limit(file, settings, "maxWindowTextLength");
        foreach (var p in langs.EnumerateObject())
            if (!All.Contains(p.Name)) throw new InvalidOperationException(Bad(file, "languages." + p.Name, "is not a known language"));
        var lists = new Dictionary<string, Entry>();
        foreach (var code in All)
        {
            if (!langs.TryGetProperty(code, out var l) || l.ValueKind != JsonValueKind.Object)
                throw new InvalidOperationException(Bad(file, $"languages.{code}", "is missing"));
            var key = $"languages.{code}";
            foreach (var p in l.EnumerateObject())
                if (!LanguageKeys.Contains(p.Name)) throw new InvalidOperationException(Bad(file, $"{key}.{p.Name}", "is not a known key"));
            var match = l.TryGetProperty("match", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() : null;
            if (match is not ("word" or "substring")) throw new InvalidOperationException(Bad(file, key + ".match", "must be \"word\" or \"substring\""));
            if (match == "substring" && !l.TryGetProperty("contextAfter", out _)) throw new InvalidOperationException(Bad(file, key + ".contextAfter", "is required for \"substring\""));
            lists[code] = new Entry(match == "substring", Strings(file, key, l, "write"), Strings(file, key, l, "writeWhole"),
                Strings(file, key, l, "destructive"), Strings(file, key, l, "destructiveWhole"), Strings(file, key, l, "contextAfter", optional: true));
        }
        return new Loaded(lists, maxName, maxWindow, Compile(lists, destructive: false, file), Compile(lists, destructive: true, file));
    }

    // ---- Reading a text ----

    private static string Prepare(string s) => s.Replace("&", "").Replace('‘', '\'').Replace('’', '\'').Replace('ʼ', '\'')
        .Replace('´', '\'').Replace('′', '\'').Replace('＇', '\'');

    private static string Ss(string s) => s.Replace("ß", "ss", StringComparison.Ordinal);

    /// <summary>Latin text, camelCase split (SaVe is <c>sa ve</c>): the denylist's fold, lower case, the German sharp s as ss.</summary>
    private static string LatinSplit(string s, bool sharpS = true)
    {
        // Normalize collapses JavaScript's white space; U+0085 is white space here too (WS), so collapse again.
        var t = Spaces.Replace(DestructiveWords.Normalize(WriteWords.SplitWords(Prepare(s))), " ");
        return sharpS ? Ss(t) : t;
    }

    /// <summary>Latin text with the case left alone (SaVe is <c>save</c>).</summary>
    private static string LatinPlain(string s) =>
        Ss(Spaces.Replace(DestructiveWords.CollapseSpaces(PlainSeparators.Replace(DestructiveWords.Fold(Prepare(s)), " ")), " ").ToLowerInvariant());

    private static string JoinSingles(string s) => Singles.Replace(s, m => m.Value.Replace(" ", ""));

    private static List<string> LatinViews(string text)
    {
        var plain = LatinPlain(text);
        // The fourth view keeps ß as it is: next to a word it is no letter a-z (Saveß).
        var views = new List<string> { LatinSplit(text), plain, JoinSingles(plain), LatinSplit(text, false) };
        // A narrow space inside a word (Sa ve with U+00A0) is read as no space at all; this only adds matches.
        var narrow = Narrow.Replace(text, "");
        if (narrow != text) { views.Add(LatinSplit(narrow)); views.Add(LatinPlain(narrow)); }
        return views;
    }

    /// <summary>Removes a trailing accelerator such as " (Y)" (with the white space around it). A loop, not a pattern, so a long text costs linear time.</summary>
    private static string StripAccelerator(string s)
    {
        var e = s.Length;
        while (e > 0 && IsWs(s[e - 1])) e--;
        if (e >= 3 && s[e - 1] == ')' && s[e - 2] is >= 'a' and <= 'z' && s[e - 3] == '(')
        {
            e -= 3;
            while (e > 0 && IsWs(s[e - 1])) e--;
            return s[..e];
        }
        return s;
    }

    /// <summary>Cuts the characters at both ends that <paramref name="isEdge"/> accepts (one pass from each end).</summary>
    private static string TrimEdges(string s, Func<Rune, bool> isEdge)
    {
        var a = s.EnumerateRunes().ToList();
        var i = 0;
        var j = a.Count;
        while (i < j && isEdge(a[i])) i++;
        while (j > i && isEdge(a[j - 1])) j--;
        var sb = new StringBuilder();
        for (var k = i; k < j; k++) sb.Append(a[k].ToString());
        return sb.ToString();
    }

    /// <summary>Whether the rune is no part of a word: anything that is not a letter, a digit or a mark.</summary>
    private static bool IsEdge(Rune r) => Rune.GetUnicodeCategory(r) is not (
        System.Globalization.UnicodeCategory.UppercaseLetter or System.Globalization.UnicodeCategory.LowercaseLetter
        or System.Globalization.UnicodeCategory.TitlecaseLetter or System.Globalization.UnicodeCategory.ModifierLetter
        or System.Globalization.UnicodeCategory.OtherLetter or System.Globalization.UnicodeCategory.DecimalDigitNumber
        or System.Globalization.UnicodeCategory.LetterNumber or System.Globalization.UnicodeCategory.OtherNumber
        or System.Globalization.UnicodeCategory.NonSpacingMark or System.Globalization.UnicodeCategory.SpacingCombiningMark
        or System.Globalization.UnicodeCategory.EnclosingMark);

    private static string BareLatin(string s) => TrimEdges(StripAccelerator(s), r => !(r.Value is (>= 'a' and <= 'z') or (>= '0' and <= '9')));

    private static string BareKana(string s) => TrimEdges(StripAccelerator(s), IsEdge);

    /// <summary>The whole-text readings of a text: itself, and what stands before its first comma (<c>Ja, fortfahren</c>).</summary>
    private static IEnumerable<string> WholeCandidates(string v, Func<string, string> bare)
    {
        var comma = v.IndexOfAny([',', '、']);
        var candidates = comma > 0 ? new[] { bare(v), bare(v[..comma]) } : [bare(v)];
        return candidates.Where(c => c.Length is > 0 and <= WholeMax);
    }

    private static string[] KanaViews(string s)
    {
        var (tight, loose) = KanaPair(s);
        return tight == loose ? [tight] : [tight, loose];
    }

    private static string KanaView(string s) => KanaPair(s).Item1;

    /// <summary>Japanese text, tight (white space between Japanese characters removed) and loose (as one space); see the engine's kanaViews.</summary>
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
        return (Finish(Spaces.Replace(BetweenJapanese.Replace(k, ""), " ")), Finish(Spaces.Replace(k, " ")));
    }

    /// <summary>A hyphen between two katakana is the long vowel mark, the result is composed again (テ and a spacing voiced mark are デ), lower case.</summary>
    private static string Finish(string s)
    {
        var t = HyphenBetweenKatakana.Replace(s, "ー");
        try { t = t.Normalize(NormalizationForm.FormC); }
        catch (ArgumentException) { }
        return t.ToLowerInvariant();
    }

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
                    if (!LetterOrDigit.IsMatch(f))
                        throw new InvalidOperationException(Bad(file, $"languages.{code}.{key}:", $"{Quoted(entry)} has no letter or digit"));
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
        // A letter a-z next to a word is a miss; a digit is not (btnSave2: form designers number their controls).
        var alt = string.Join('|', latinWords.OrderByDescending(w => w.Length).Select(Regex.Escape));
        var regex = alt.Length == 0 ? null : new Regex($"(?<![a-z])({alt})(?![a-z])", RegexOptions.CultureInvariant);
        return new Tables(regex, shown, latinWhole, kana, kanaWhole, after);
    }

    private static bool ActionAfter(string kana, int end, List<string> after) =>
        end >= kana.Length || !Rune.TryGetRuneAt(kana, end, out var r) || IsEdge(r) || after.Any(c => string.CompareOrdinal(kana, end, c, 0, c.Length) == 0);

    /// <summary>Whether the text has a character that cannot be read safely: unassigned here, or a bidirectional override.</summary>
    private static bool HasUnreadableCharacter(string text)
    {
        foreach (var r in text.EnumerateRunes())
            if (Rune.GetUnicodeCategory(r) == System.Globalization.UnicodeCategory.OtherNotAssigned || r.Value is 0x202D or 0x202E) return true;
        return false;
    }

    private static string? Find(string? text, bool destructive, bool running)
    {
        if (string.IsNullOrEmpty(text)) return null;
        var data = Data.Value;
        // Fail closed, on the raw text before anything reads it: too long to be a label, a character nobody can read safely.
        if (text.Length > (running ? data.MaxWindowTextLength : data.MaxNameLength)) return TooLong;
        if (HasUnreadableCharacter(text)) return UnknownCharacter;
        var t = destructive ? data.Destructive : data.Write;
        var views = LatinViews(text);
        if (t.Latin is not null)
            foreach (var v in views)
            {
                var m = t.Latin.Match(v);
                if (m.Success) return t.Shown[m.Groups[1].Value];
            }
        foreach (var v in views)
            foreach (var b in WholeCandidates(v, BareLatin))
                if (t.LatinWhole.TryGetValue(b, out var whole)) return whole;
        foreach (var kana in KanaViews(text))
        {
            foreach (var w in t.Kana)
                for (var i = kana.IndexOf(w, StringComparison.Ordinal); i >= 0; i = kana.IndexOf(w, i + 1, StringComparison.Ordinal))
                    if (!running || ActionAfter(kana, i + w.Length, t.After)) return t.Shown[w];
            foreach (var b in WholeCandidates(kana, BareKana))
                if (t.KanaWhole.TryGetValue(b, out var k)) return k;
        }
        return null;
    }

    /// <summary>The write word a control's text has (the entry as the file spells it), or null. <paramref name="running"/>:
    /// the text is a window's title or static text, where a Japanese word counts only used as an action.</summary>
    public static string? FindWrite(string? text, bool running = false) => Find(text, destructive: false, running);

    /// <summary>The destructive word a control's text has, or null.</summary>
    public static string? FindDestructive(string? text) => Find(text, destructive: true, running: false);

    public static bool HasWrite(string? text, bool running = false) => FindWrite(text, running) is not null;

    /// <summary>What a refusal shows: <c>("buchen" in "Beleg buchen")</c>, the text cut to 40 characters and without control
    /// characters or double quotes. A text that was too long is not quoted.</summary>
    public static string Quote(string word, string text)
    {
        if (word == TooLong) return $"({word} ({text.Length} characters))";
        var clean = new StringBuilder();
        foreach (var r in text.EnumerateRunes())
            if (!DestructiveWords.IsInvisible(r) && !Rune.IsControl(r)) clean.Append(r.ToString());
        var runes = clean.ToString().Replace('"', '\'').EnumerateRunes().ToList();
        var shown = runes.Count > 40 ? string.Concat(runes.Take(40).Select(r => r.ToString())) + "…" : string.Concat(runes.Select(r => r.ToString()));
        return $"(\"{word}\" in \"{shown}\")";
    }
}
