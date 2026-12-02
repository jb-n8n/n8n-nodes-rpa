using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Rpa.Runner.Core.Policy;

/// <summary>
/// The write and destructive words per language: <c>language-words.json</c>, the engine's file (packages/engine/src/policy/
/// language-words.json, policy/language-words.ts), embedded at build so the runner and the engine read one source. A
/// control whose name or automation id has one of the words is a write that repair and probe modes refuse to act on.
/// <para>
/// Matching, as the engine does it. Latin-script languages (en, de, fr, es): the text is read as words (<see
/// cref="WriteWords.SplitWords"/>), folded as <see cref="DestructiveWords.Normalize"/> folds it (case, accents, look-alike
/// letters) with the German sharp s as ss, and an entry matches as a whole word or phrase: a letter or digit next to it is
/// a miss, so Gespeichert and Postfach are not writes. An entry with an umlaut also matches its ae/oe/ue spelling. Japanese
/// has no spaces, so an entry matches anywhere in the text after NFKC (full-width letters, half-width katakana), with the
/// voicing marks kept (ホスト is not ポスト). A "whole" entry (yes, はい) counts only as the whole text of the control,
/// without punctuation or an accelerator such as (Y) around it.
/// </para>
/// <para>
/// The languages a setting turns on (<see cref="Resolve"/>): no setting, an empty list or a code that is not a language here
/// is all five, so a mistake never narrows the check; English is always on.
/// </para>
/// </summary>
public static class LanguageWords
{
    public const string ResourceName = "language-words.json";

    /// <summary>The languages the file has, in its order.</summary>
    public static readonly IReadOnlyList<string> All = ["en", "de", "fr", "es", "ja"];

    private sealed record Entry(bool Substring, string[] Write, string[] WriteWhole, string[] Destructive, string[] DestructiveWhole);

    private static readonly Lazy<IReadOnlyDictionary<string, Entry>> Lists = new(Read);

    private static IReadOnlyDictionary<string, Entry> Read()
    {
        using var stream = typeof(LanguageWords).Assembly.GetManifestResourceStream(ResourceName)
                           ?? throw new InvalidOperationException($"{ResourceName} is not embedded");
        using var doc = JsonDocument.Parse(stream);
        var result = new Dictionary<string, Entry>();
        foreach (var l in doc.RootElement.GetProperty("languages").EnumerateObject())
        {
            string[] Strings(string name) => l.Value.GetProperty(name).EnumerateArray().Select(e => e.GetString()!).ToArray();
            result[l.Name] = new Entry(l.Value.GetProperty("match").GetString() == "substring",
                Strings("write"), Strings("writeWhole"), Strings("destructive"), Strings("destructiveWhole"));
        }
        foreach (var code in All) if (!result.ContainsKey(code)) throw new InvalidOperationException($"{ResourceName} has no {code}");
        return result;
    }

    /// <summary>The language a code names (lower case, by its first part: <c>de-DE</c> is <c>de</c>), or null.</summary>
    public static string? Parse(string? code)
    {
        if (code is null) return null;
        var first = code.Trim().ToLowerInvariant().Split('-', '_')[0];
        return All.FirstOrDefault(l => l == first);
    }

    /// <summary>The languages a setting turns on: English and those listed; all five for no setting, an empty list or a
    /// list with a code that is not a language here.</summary>
    public static IReadOnlyList<string> Resolve(IEnumerable<string?>? setting)
    {
        var codes = setting?.ToList();
        if (codes is null || codes.Count == 0) return All;
        var on = new HashSet<string> { "en" };
        foreach (var c in codes)
        {
            var lang = Parse(c);
            if (lang is null) return All;
            on.Add(lang);
        }
        return All.Where(on.Contains).ToList();
    }

    private static string LatinView(string s) => DestructiveWords.Normalize(WriteWords.SplitWords(s)).Replace("ß", "ss", StringComparison.Ordinal);

    private static string KanaView(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var r in WriteWords.SplitWords(s).EnumerateRunes())
            if (!DestructiveWords.IsInvisible(r)) sb.Append(r.ToString());
        string nfkc;
        try { nfkc = sb.ToString().Normalize(NormalizationForm.FormKC); }
        catch (ArgumentException) { nfkc = sb.ToString(); }
        return DestructiveWords.CollapseSpaces(nfkc).ToLowerInvariant();
    }

    private static string Transliterate(string s) => s.Replace("ä", "ae").Replace("ö", "oe").Replace("ü", "ue")
        .Replace("Ä", "Ae").Replace("Ö", "Oe").Replace("Ü", "Ue").Replace("ß", "ss");

    private static IEnumerable<string> Forms(string entry, bool latin)
    {
        if (!latin) { yield return KanaView(entry); yield break; }
        yield return LatinView(entry);
        if (entry.IndexOfAny(['ä', 'ö', 'ü', 'Ä', 'Ö', 'Ü', 'ß']) >= 0) yield return LatinView(Transliterate(entry));
    }

    private static readonly Regex Accelerator = new(@"\s*\(\s*[a-z]\s*\)\s*\z", RegexOptions.CultureInvariant);
    private static readonly Regex EdgePunctuation = new(@"^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+\z", RegexOptions.CultureInvariant);

    /// <summary>A whole-text entry is compared without an accelerator such as (Y) and without punctuation around it.</summary>
    private static string Bare(string s) => EdgePunctuation.Replace(Accelerator.Replace(s, ""), "");

    private sealed record Compiled(Regex? Latin, HashSet<string> LatinWhole, List<string> Kana, HashSet<string> KanaWhole);

    private static readonly ConcurrentDictionary<string, Compiled> Cache = new();

    private static Compiled Compile(IReadOnlyList<string> languages, bool destructive) =>
        Cache.GetOrAdd($"{(destructive ? "d" : "w")}:{string.Join(',', languages)}", _ =>
        {
            var latinWords = new HashSet<string>();
            var latinWhole = new HashSet<string>();
            var kana = new List<string>();
            var kanaWhole = new HashSet<string>();
            foreach (var code in languages)
            {
                var e = Lists.Value[code];
                var latin = !e.Substring;
                foreach (var w in destructive ? e.Destructive : e.Write)
                    foreach (var f in Forms(w, latin)) { if (latin) latinWords.Add(f); else kana.Add(f); }
                foreach (var w in destructive ? e.DestructiveWhole : e.WriteWhole)
                    foreach (var f in Forms(w, latin)) (latin ? latinWhole : kanaWhole).Add(f);
            }
            var alt = string.Join('|', latinWords.OrderByDescending(w => w.Length).Select(Regex.Escape));
            var regex = alt.Length == 0 ? null : new Regex($@"(?<![\p{{L}}\p{{N}}])(?:{alt})(?![\p{{L}}\p{{N}}])", RegexOptions.CultureInvariant);
            return new Compiled(regex, latinWhole, kana, kanaWhole);
        });

    private static bool Matches(string? text, IReadOnlyList<string>? languages, bool destructive)
    {
        if (string.IsNullOrEmpty(text)) return false;
        var c = Compile(languages ?? All, destructive);
        var latin = LatinView(text);
        if (c.Latin is not null && c.Latin.IsMatch(latin)) return true;
        if (c.LatinWhole.Contains(Bare(latin))) return true;
        var kana = KanaView(text);
        return c.Kana.Any(w => kana.Contains(w, StringComparison.Ordinal)) || c.KanaWhole.Contains(Bare(kana));
    }

    /// <summary>Whether the text, read as words, has a write word of the languages (default: all five).</summary>
    public static bool HasWrite(string? text, IReadOnlyList<string>? languages = null) => Matches(text, languages, destructive: false);

    /// <summary>Whether the text, read as words, has a destructive word of the languages (default: all five).</summary>
    public static bool HasDestructive(string? text, IReadOnlyList<string>? languages = null) => Matches(text, languages, destructive: true);
}
