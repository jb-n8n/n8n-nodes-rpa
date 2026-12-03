using System.Security.Cryptography;
using System.Text;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The machine key as the protocol uses it (EcdsaMachineKey over a software key): the public key and the
/// signature in exactly the protocol's form (docs/reference/rpa-control-protocol.md, Formats and Signatures), and the
/// keys it refuses. The machine's key in the Windows key store is the same class over a CNG key
/// (MachineKeyWindowsTests).</summary>
public sealed class MachineKeyTests
{
    private const string MachineId = "i8AdfsWD1_s4V5Rk6lEhRg";
    private const string Nonce = "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2";

    // The generator point G of P-256 (SEC 2, 2.4.2; FIPS 186-4, D.1.2.3): the public key of the private key 1.
    private const string GeneratorX = "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296";
    private const string GeneratorY = "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5";

    // SubjectPublicKeyInfo DER of a P-256 key up to its point (RFC 5480): SEQUENCE { SEQUENCE { id-ecPublicKey,
    // prime256v1 }, BIT STRING { 04 (uncompressed) ...
    private const string SpkiPrefix = "3059301306072a8648ce3d020106082a8648ce3d03010703420004";

    private static string Base64Url(byte[] raw) => Convert.ToBase64String(raw).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static byte[] FromBase64Url(string text)
    {
        var padded = text.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(padded + new string('=', (4 - padded.Length % 4) % 4));
    }

    private static string MachineText() => ControlSignatures.MachineText("rpa.example.com:443", MachineId, Nonce);

    [Fact]
    public void The_public_key_is_the_SubjectPublicKeyInfo_DER_with_an_uncompressed_point_in_base64url()
    {
        var one = new byte[32];
        one[31] = 1;
        var parameters = new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            D = one,
            Q = new ECPoint { X = Convert.FromHexString(GeneratorX), Y = Convert.FromHexString(GeneratorY) },
        };
        using var key = new EcdsaMachineKey(ECDsa.Create(parameters), "software");

        var expected = Base64Url(Convert.FromHexString(SpkiPrefix + GeneratorX + GeneratorY));
        Assert.Equal(122, expected.Length);
        Assert.Equal(expected, key.PublicKey);
    }

    [Fact]
    public void A_signature_is_r_and_s_of_32_bytes_each_in_base64url_and_verifies_with_the_public_key_as_sent()
    {
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var text = MachineText();

        // The connector takes the key's Sign as its signer.
        var options = new ControlConnectorOptions(new Uri("https://rpa.example.com"), MachineId, key.Sign, "0.3.0");
        var signature = options.Sign(text);

        Assert.Matches("^[A-Za-z0-9_-]{86}$", signature);
        var raw = FromBase64Url(signature);
        Assert.Equal(64, raw.Length);

        // Checked here without the protocol code: the public key exactly as the auth and enroll messages carry it,
        // ECDSA over SHA-256 of the UTF-8 text, r and s side by side (IEEE P1363), not DER.
        using var verifier = ECDsa.Create();
        verifier.ImportSubjectPublicKeyInfo(FromBase64Url(key.PublicKey), out var read);
        Assert.Equal(91, read);
        var bytes = Encoding.UTF8.GetBytes(text);
        Assert.True(verifier.VerifyData(bytes, raw, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
        Assert.False(verifier.VerifyData(bytes, raw, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence));
        Assert.False(verifier.VerifyData(Encoding.UTF8.GetBytes(text + "0"), raw, HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));

        Assert.True(ControlSignatures.Verify(key.PublicKey, text, signature));
        Assert.True(ControlSignatures.Verify(key.PublicKey, ControlSignatures.DataText("rpa.example.com:443", MachineId, "8ab10da91324e43d5eb22c2e78e3b918", Nonce),
            key.Sign(ControlSignatures.DataText("rpa.example.com:443", MachineId, "8ab10da91324e43d5eb22c2e78e3b918", Nonce))));
    }

    [Theory]
    [InlineData("")]
    [InlineData("hello")]
    [InlineData("rpa-control/1")]
    [InlineData("rpa-control/1\nmachine")]
    [InlineData("rpa-control/1\nmachine\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg")]
    [InlineData("rpa-control/1\nmachine\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\naa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2\n")]
    [InlineData("rpa-control/1\nmachine\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\naa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2\nmore")]
    [InlineData("rpa-control/1\nlogin\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\naa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2")]
    [InlineData("rpa-control/2\nmachine\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\naa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2")]
    [InlineData("rpa-control/1\nmachine\nrpa.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\nnot-a-nonce")]
    [InlineData("rpa-control/1\nmachine\nRPA.example.com:443\ni8AdfsWD1_s4V5Rk6lEhRg\naa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2")]
    [InlineData("rpa-control/1\nmachine\n\n\n")]
    public void The_key_signs_only_texts_of_an_rpa_control_purpose(string text)
    {
        using var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        var e = Assert.Throws<ArgumentException>(() => key.Sign(text));
        Assert.Equal("text", e.ParamName);
    }

    [Fact]
    public void A_key_on_another_curve_is_refused_with_a_plain_message_that_holds_none_of_the_key()
    {
        var p384 = ECDsa.Create(ECCurve.NamedCurves.nistP384);
        var secret = p384.ExportParameters(true).D!;

        var e = Assert.Throws<MachineKeyException>(() => new EcdsaMachineKey(p384, "rpa-machine"));

        Assert.Equal("The machine key rpa-machine is not an ECDSA P-256 key, the only kind RPA Control accepts. It was left as it is.", e.Message);
        Assert.Null(e.InnerException);
        // Not Assert.DoesNotContain: its failure message would print the private key.
        var told = e.ToString();
        var leaked = told.Contains(Convert.ToHexString(secret), StringComparison.OrdinalIgnoreCase)
            || told.Contains(Convert.ToBase64String(secret), StringComparison.Ordinal)
            || told.Contains(Base64Url(secret), StringComparison.Ordinal);
        Assert.False(leaked, "the refusal holds the private key");
        // A refused key is disposed: nothing keeps it.
        Assert.Throws<ObjectDisposedException>(() => p384.SignData(new byte[] { 1 }, HashAlgorithmName.SHA256));
    }

    [Fact]
    public void A_key_without_its_private_half_is_refused()
    {
        var publicOnly = ECDsa.Create();
        using (var full = ECDsa.Create(ECCurve.NamedCurves.nistP256))
            publicOnly.ImportSubjectPublicKeyInfo(full.ExportSubjectPublicKeyInfo(), out _);

        var e = Assert.Throws<MachineKeyException>(() => new EcdsaMachineKey(publicOnly, "rpa-machine"));

        Assert.StartsWith("The machine key rpa-machine cannot sign (", e.Message, StringComparison.Ordinal);
        Assert.EndsWith("). It was left as it is.", e.Message, StringComparison.Ordinal);
        Assert.Null(e.InnerException);
    }

    [Fact]
    public void A_disposed_key_signs_nothing()
    {
        var key = new EcdsaMachineKey(ECDsa.Create(ECCurve.NamedCurves.nistP256), "software");
        key.Dispose();
        key.Dispose();
        Assert.Throws<ObjectDisposedException>(() => key.Sign(MachineText()));
    }
}
