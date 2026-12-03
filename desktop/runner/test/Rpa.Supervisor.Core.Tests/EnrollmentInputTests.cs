using System.Text;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The enrollment token as rpa enroll reads it from standard input (EnrollmentInput): the bytes an operator's
/// pipe may send, a byte order mark first and a line end after, give the token; nothing else is changed, and a value
/// that is still not a token is described without showing it.</summary>
public sealed class EnrollmentInputTests
{
    // Not a secret: rpa_et_ and 32 bytes of "3" in base64url.
    private static readonly string Token = "rpa_et_" + string.Concat(Enumerable.Repeat("MzMz", 10)) + "MzM";

    private static readonly byte[] Utf8Bom = [0xEF, 0xBB, 0xBF];

    private static string Read(byte[] bytes) => EnrollmentInput.ReadToken(new MemoryStream(bytes));

    private static byte[] Utf8(string text) => Encoding.UTF8.GetBytes(text);

    [Fact]
    public void A_token_after_a_UTF8_byte_order_mark_and_before_CRLF_is_the_token_and_parses()
    {
        var read = Read([.. Utf8Bom, .. Utf8(Token + "\r\n")]);

        Assert.Equal(Token, read);
        Assert.Equal(Token, ControlSignatures.ParseSecret(SecretKinds.EnrollmentToken, read));
    }

    [Fact]
    public void A_token_in_UTF16_with_its_byte_order_mark_is_the_token()
    {
        Assert.Equal(Token, Read([.. Encoding.Unicode.GetPreamble(), .. Encoding.Unicode.GetBytes(Token + "\r\n")]));
    }

    [Theory]
    [InlineData("{0}\n")]
    [InlineData("{0}\r\n")]
    [InlineData("{0}")]
    [InlineData("  {0} \t\r\n")]
    [InlineData("{0}\r\nthe next line\r\n")]
    [InlineData("﻿{0}\r\n")]
    public void The_first_line_without_white_space_around_it_is_the_token(string input)
    {
        Assert.Equal(Token, Read(Utf8(string.Format(System.Globalization.CultureInfo.InvariantCulture, input, Token))));
    }

    [Theory]
    [InlineData("")]
    [InlineData("\r\n")]
    [InlineData("﻿")]
    public void No_line_is_an_empty_token(string input)
    {
        Assert.Equal("", Read([.. Utf8Bom, .. Utf8(input)]));
    }

    [Fact]
    public void Nothing_inside_the_line_is_changed()
    {
        var spaced = Token[..20] + " " + Token[20..];
        var read = Read([.. Utf8Bom, .. Utf8(spaced + "\r\n")]);

        Assert.Equal(spaced, read);
        Assert.Throws<ControlProtocolException>(() => ControlSignatures.ParseSecret(SecretKinds.EnrollmentToken, read));
    }

    [Theory]
    [InlineData("{0}x", "it has 44 characters after rpa_et_")]
    [InlineData("∩╗┐{0}", "it does not start with rpa_et_ (53 characters), and U+2229 at 0, U+2557 at 1, U+2510 at 2 are not A-Z a-z 0-9 - _")]
    [InlineData("?{0}", "it does not start with rpa_et_ (51 characters), and U+003F at 0 is not A-Z a-z 0-9 - _")]
    [InlineData("", "it does not start with rpa_et_ (0 characters)")]
    public void A_value_that_is_not_a_token_is_described_without_any_of_it(string value, string described)
    {
        value = string.Format(System.Globalization.CultureInfo.InvariantCulture, value, Token);

        var said = EnrollmentInput.Describe(value);

        Assert.Equal(described, said);
        Assert.False(said.Contains(Token[7..15], StringComparison.Ordinal), "the description holds a part of the token");
    }
}
