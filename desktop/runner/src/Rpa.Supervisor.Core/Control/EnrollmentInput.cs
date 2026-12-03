using System.Text;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// The enrollment token as rpa enroll is given it on standard input (piped from a file, a variable or another program):
/// the first line, read as UTF-8 (a byte order mark of UTF-8 or UTF-16 says otherwise and is dropped), without a
/// leading byte order mark and without white space around it. Nothing else is changed: the form is checked after that,
/// strictly (Enrollment). Describe says what is wrong with a value without showing any of it.
/// </summary>
public static class EnrollmentInput
{
    public static string ReadToken(Stream input) => ReadLines(input, 1)[0];

    /// <summary>The first count lines of input, read as ReadToken reads its line, through one reader (a second one would
    /// miss what the first read ahead): the first without a leading byte order mark and white space around it, the
    /// others as they are (a password keeps its spaces). A line that is not there is empty. rpa enroll gives the token
    /// and then, with --proxy, the proxy's address or PAC URL and, with --proxy-credential, its user name and password;
    /// the installer's check gives the same lines without the token.</summary>
    public static IReadOnlyList<string> ReadLines(Stream input, int count)
    {
        using var reader = new StreamReader(input, new UTF8Encoding(false), detectEncodingFromByteOrderMarks: true, bufferSize: 1024, leaveOpen: true);
        var lines = new List<string>(count);
        for (var i = 0; i < count; i++)
        {
            var line = reader.ReadLine() ?? "";
            lines.Add(i == 0 ? Clean(line) : line);
        }
        return lines;
    }

    /// <summary>A line without a leading byte order mark (U+FEFF) and without white space around it.</summary>
    public static string Clean(string line) => (line.Length > 0 && line[0] == '﻿' ? line[1..] : line).Trim();

    /// <summary>What is wrong with a value given as an enrollment token, in words that show none of it: its length
    /// after the prefix, and the code point and place of each character outside A-Z a-z 0-9 - _ (no such character is
    /// part of a token).</summary>
    public static string Describe(string token)
    {
        var prefix = ControlProtocol.SecretPrefixes[SecretKinds.EnrollmentToken];
        var head = token.StartsWith(prefix, StringComparison.Ordinal)
            ? $"it has {token.Length - prefix.Length} characters after {prefix}"
            : $"it does not start with {prefix} ({token.Length} characters)";
        var odd = token.Select((c, i) => (c, i)).Where(p => !(char.IsAsciiLetterOrDigit(p.c) || p.c is '-' or '_'))
            .Take(8).Select(p => $"U+{(int)p.c:X4} at {p.i}").ToList();
        return odd.Count == 0 ? head : $"{head}, and {string.Join(", ", odd)} {(odd.Count == 1 ? "is" : "are")} not A-Z a-z 0-9 - _";
    }
}
