using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Rpa.Runner.Core.Policy;

/// <summary>
/// The engine's write words (hasWriteWord in packages/engine/src/proposal/desktop.ts): a name or automation id that reads
/// like save, post, submit and the like, in the languages of <see cref="LanguageWords"/> (English, German, French, Spanish
/// and Japanese; the engine's language-words.json, embedded). Repair and probe acts are refused on such a control, and a
/// probe click is refused in a window whose title or static text has one. A hint, not a proof: a write control named
/// otherwise is caught by the policy's writeControls, and in probe mode by the structure (RunnerService.CheckProbe: no
/// command in a dialog, none at all before the policy lists the app's writes).
/// <para>The matching logic exists twice (TypeScript in the engine, C# here; the recorder links these files); the shared test
/// fixture, the inventory, invisible-ranges.json, recorded-write-clicks.json and the embedded-bytes test keep them in step.</para>
/// </summary>
public static partial class WriteWords
{
    // ECMAScript: the classes as JavaScript reads them (a word character is [A-Za-z0-9_]).
    [GeneratedRegex("([a-z0-9])([A-Z])", RegexOptions.ECMAScript)] private static partial Regex Hump();
    [GeneratedRegex(@"[_.\-]+", RegexOptions.ECMAScript)] private static partial Regex Separators();

    /// <summary>The engine's <c>words</c>: <c>btnPost</c> -> <c>btn Post</c>, <c>save_as</c> -> <c>save as</c>.</summary>
    public static string SplitWords(string text) => Separators().Replace(Hump().Replace(text, "$1 $2"), " ");

    /// <summary>Whether the text, read as words (<see cref="SplitWords"/>) and folded as the destructive list folds it
    /// (<see cref="DestructiveWords.Normalize"/>: look-alike letters, accents, invisible characters, full-width forms,
    /// lower case), has a write word of the five languages: the engine's hasWriteWord does the same. <paramref name="running"/>:
    /// the text is a window's title or static text, where a Japanese word counts only used as an action.</summary>
    public static bool Has(string? text, bool running = false) => LanguageWords.HasWrite(text, running);

    /// <summary>The write word the text has (the entry as the file spells it), or null.</summary>
    internal static string? Find(string? text, bool running = false) => LanguageWords.FindWrite(text, running);
}

/// <summary>
/// The destructive words of a desktop control (the engine's destructiveWordOf, packages/engine/src/policy/destructive.ts):
/// the destructive lists of <see cref="LanguageWords"/> in all five languages (delete, Löschen, Supprimer, Eliminar, 削除,
/// discard, log out and the like). Probe and repair modes refuse a control whose name or automation id (read as words,
/// btnReject -> btn Reject) has one. The browser agent's English DENYLIST is a separate list and is not this one.
/// </summary>
public static partial class DestructiveWords
{
    /// <summary>The destructive word the text has (the entry as the file spells it), or null.</summary>
    internal static string? Find(string? text) => LanguageWords.FindDestructive(text);

    /// <summary>Whether the text has a destructive word: normalized as the engine's normalizeForDenylist does
    /// (<see cref="Normalize"/>), so a zero-width character, a soft hyphen, a homoglyph, an accent or a full-width letter does
    /// not hide the word.</summary>
    public static bool Has(string? text) => Find(text) is not null;

    /// <summary>The engine's INVISIBLE (packages/engine/src/policy/fold.ts): every format character, the variation selectors
    /// and the fillers that render blank. A character this runtime does not know is not one: it reads as unassigned, and
    /// <see cref="LanguageWords"/> fails closed on it.</summary>
    public static bool IsInvisible(Rune r) =>
        r.Value is 0x034F or 0x115F or 0x1160 or 0x17B4 or 0x17B5 or 0x180E or 0x2800 or 0x3164 or 0xFFA0
            or (>= 0x180B and <= 0x180D) or 0x180F or (>= 0xFE00 and <= 0xFE0F) or (>= 0xE0100 and <= 0xE01EF)
        || Rune.GetUnicodeCategory(r) == UnicodeCategory.Format;

    /// <summary>The engine's HOMOGLYPHS, entry for entry: Cyrillic and Greek letters that render like Latin ones.</summary>
    public static readonly IReadOnlyDictionary<char, char> Homoglyphs = new Dictionary<char, char>
    {
        ['\u0430'] = 'a', ['\u0432'] = 'b', ['\u0435'] = 'e', ['\u0451'] = 'e', ['\u043a'] = 'k', ['\u043c'] = 'm', ['\u043d'] = 'h',
        ['\u043e'] = 'o', ['\u0440'] = 'p', ['\u0441'] = 'c', ['\u0442'] = 't', ['\u0443'] = 'y', ['\u0445'] = 'x', ['\u0456'] = 'i',
        ['\u0457'] = 'i', ['\u0458'] = 'j', ['\u0455'] = 's', ['\u0501'] = 'd', ['\u051b'] = 'q', ['\u051d'] = 'w', ['\u04cf'] = 'l',
        ['\u04bb'] = 'h', ['\u0131'] = 'i', ['\u0410'] = 'A', ['\u0412'] = 'B', ['\u0415'] = 'E', ['\u0401'] = 'E', ['\u041a'] = 'K', ['\u041c'] = 'M',
        ['\u041d'] = 'H', ['\u041e'] = 'O', ['\u0420'] = 'P', ['\u0421'] = 'C', ['\u0422'] = 'T', ['\u0423'] = 'Y', ['\u0425'] = 'X',
        ['\u0406'] = 'I', ['\u0408'] = 'J', ['\u0405'] = 'S', ['\u0500'] = 'D', ['\u04c0'] = 'I', ['\u03b1'] = 'a', ['\u03b5'] = 'e',
        ['\u03b9'] = 'i', ['\u03ba'] = 'k', ['\u03bd'] = 'v', ['\u03bf'] = 'o', ['\u03c1'] = 'p', ['\u03c4'] = 't', ['\u03c5'] = 'u',
        ['\u03c7'] = 'x', ['\u03f2'] = 'c', ['\u0391'] = 'A', ['\u0392'] = 'B', ['\u0395'] = 'E', ['\u0396'] = 'Z', ['\u0397'] = 'H',
        ['\u0399'] = 'I', ['\u039a'] = 'K', ['\u039c'] = 'M', ['\u039d'] = 'N', ['\u039f'] = 'O', ['\u03a1'] = 'P', ['\u03a4'] = 'T',
        ['\u03a5'] = 'Y', ['\u03a7'] = 'X',
    };

    [GeneratedRegex(@"(\p{Ll})(\p{Lu})")] private static partial Regex LowerUpper();
    [GeneratedRegex(@"(\p{Lu})(\p{Lu}\p{Ll})")] private static partial Regex UpperUpperLower();
    [GeneratedRegex("[_\\-\u2010-\u2015]+")] private static partial Regex Dashes();
    // JavaScript's \s, character for character (.NET's own \s also takes U+0085 and leaves out U+FEFF).
    [GeneratedRegex("[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+")] private static partial Regex Spaces();

    /// <summary>Runs of whitespace (JavaScript's <c>\s</c>) as one space.</summary>
    internal static string CollapseSpaces(string s) => Spaces().Replace(s, " ");

    /// <summary>The engine's fold: per code point NFKC then NFD with combining marks dropped, invisible characters dropped
    /// and homoglyphs mapped to Latin. Case is kept.</summary>
    internal static string Fold(string text)
    {
        var folded = new StringBuilder(text.Length);
        foreach (var r in text.EnumerateRunes())
        {
            if (IsInvisible(r)) continue;
            string decomposed;
            try { decomposed = r.ToString().Normalize(NormalizationForm.FormKC).Normalize(NormalizationForm.FormD); }
            catch (ArgumentException) { decomposed = r.ToString(); }
            foreach (var f in decomposed.EnumerateRunes())
            {
                var cat = Rune.GetUnicodeCategory(f);
                if (cat is UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark) continue;
                if (f.IsBmp && Homoglyphs.TryGetValue((char)f.Value, out var latin)) folded.Append(latin);
                else folded.Append(f.ToString());
            }
        }
        return folded.ToString();
    }

    /// <summary>
    /// The engine's normalizeForDenylist: the fold, then camelCase split, underscores and dashes (ASCII and U+2010 to
    /// U+2015) as spaces, whitespace collapsed, lower case.
    /// </summary>
    public static string Normalize(string text)
    {
        var s = UpperUpperLower().Replace(LowerUpper().Replace(Fold(text), "$1 $2"), "$1 $2");
        return Spaces().Replace(Dashes().Replace(s, " "), " ").ToLowerInvariant();
    }
}
