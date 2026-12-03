using System.Security.Cryptography;

namespace Rpa.Supervisor.Core.Control;

/// <summary>
/// The machine's ECDSA P-256 key, as rpa-control/1 uses it (docs/reference/rpa-control-protocol.md, Signatures). On
/// Windows it is Rpa.Supervisor's MachineKey, in the machine key store and not exportable; in tests a software key
/// (EcdsaMachineKey). No member returns the private key: it never leaves the key.
/// </summary>
public interface IMachineKey : IDisposable
{
    /// <summary>The public key as the protocol writes it: SubjectPublicKeyInfo DER with an uncompressed point (91
    /// bytes) in base64url without padding (122 characters).</summary>
    string PublicKey { get; }

    /// <summary>Signs a text the protocol defines (ControlSignatures.SignedText: "rpa-control/1", a purpose and that
    /// purpose's fields, one per line): ECDSA over SHA-256 of its UTF-8 bytes, the signature as r and s of 32 bytes each
    /// (IEEE P1363, 64 bytes) in base64url without padding (86 characters). Any other text is refused with
    /// ArgumentException. This is the form ControlConnectorOptions.Sign takes.</summary>
    string Sign(string text);
}

/// <summary>The machine key cannot be made, opened or used, or is not one RPA Control accepts. The message is plain:
/// the key's name and what is wrong (with an error's type and code), never key material and never another exception's
/// message, and no inner exception carries one.</summary>
public sealed class MachineKeyException(string message) : Exception(message)
{
    /// <summary>The refusal of a key that is not ECDSA P-256 (another curve or another algorithm).</summary>
    public static MachineKeyException NotP256(string name) =>
        new($"The machine key {name} is not an ECDSA P-256 key, the only kind RPA Control accepts. It was left as it is.");

    /// <summary>An error as a message may show it: its type and its code, not its message.</summary>
    public static string Describe(Exception e) => $"{e.GetType().Name} 0x{e.HResult:X8}";
}

/// <summary>
/// An IMachineKey over an ECDsa key: a software key in tests, and the CNG key of the machine key store on Windows
/// (MachineKey). It takes the key over and disposes it with itself. It refuses (MachineKeyException, and disposes the
/// key) a key that is not ECDSA P-256 or that cannot sign or whose signatures do not verify with its public key. It
/// cannot tell whether a key can be exported: the key store can (MachineKey).
/// </summary>
public sealed class EcdsaMachineKey : IMachineKey
{
    // Signed once to prove the key signs, then thrown away. It is not a text of the protocol, so the signature is
    // worth nothing to RPA Control.
    private const string Check = "RPA machine key check";

    private readonly ECDsa _key;
    private readonly object _gate = new();
    private bool _disposed;

    /// <param name="key">The key; this object owns it from now on, also when it refuses it.</param>
    /// <param name="name">The key's name, for messages.</param>
    public EcdsaMachineKey(ECDsa key, string name)
    {
        ArgumentNullException.ThrowIfNull(key);
        try
        {
            PublicKey = Checked(key, name);
        }
        catch
        {
            key.Dispose();
            throw;
        }
        _key = key;
    }

    /// <summary>The key's public key, once the key is P-256 and signs what its public key verifies.</summary>
    private static string Checked(ECDsa key, string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        string publicKey;
        try
        {
            publicKey = ControlSignatures.PublicKeyText(key);
        }
        catch (Exception e) when (e is CryptographicException or ControlProtocolException or NotSupportedException)
        {
            throw MachineKeyException.NotP256(name);
        }
        string check;
        try
        {
            check = ControlSignatures.Sign(key, Check);
        }
        catch (Exception e) when (e is CryptographicException or NotSupportedException)
        {
            throw new MachineKeyException($"The machine key {name} cannot sign ({MachineKeyException.Describe(e)}). It was left as it is.");
        }
        if (!ControlSignatures.Verify(publicKey, Check, check))
            throw new MachineKeyException($"The machine key {name} makes signatures its public key does not verify. It was left as it is.");
        return publicKey;
    }

    public string PublicKey { get; }

    public string Sign(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        if (!IsProtocolText(text)) throw new ArgumentException("The machine key signs only the texts of rpa-control/1.", nameof(text));
        lock (_gate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            return ControlSignatures.Sign(_key, text);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            _key.Dispose();
        }
    }

    /// <summary>Exactly a text ControlSignatures.SignedText makes: the protocol's name, a purpose it defines, and that
    /// purpose's fields, each in its format.</summary>
    private static bool IsProtocolText(string text)
    {
        var lines = text.Split('\n');
        if (lines.Length < 2 || lines[0] != ControlProtocol.Name || !ControlSignatures.Purposes.TryGetValue(lines[1], out var names)
            || lines.Length != names.Count + 2) return false;
        var fields = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var i = 0; i < names.Count; i++) fields[names[i]] = lines[i + 2];
        try
        {
            return ControlSignatures.SignedText(lines[1], fields) == text;
        }
        catch (ControlProtocolException)
        {
            return false;
        }
    }
}
