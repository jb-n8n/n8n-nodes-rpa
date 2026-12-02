using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.RegularExpressions;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// The machine's key for RPA Control (docs/reference/rpa-control-protocol.md, Signatures) in Windows CNG: ECDSA P-256 in
/// the machine key store of the Microsoft Software Key Storage Provider, made not exportable and usable by SYSTEM only
/// (the account the RPA Supervisor service runs as). The private key never leaves the key store: nothing here exports
/// it, writes it or names it in a message. Signing goes through EcdsaMachineKey, in the protocol's form.
/// Making a key and opening one are separate steps: Create never replaces a key and Open never makes one. A key under the
/// name that cannot be opened, is not ECDSA P-256 or can be exported is refused with MachineKeyException and left as it
/// is, because a new key would change the machine's identity without anyone deciding so.
/// </summary>
[SupportedOSPlatform("windows")]
public static class MachineKey
{
    internal static readonly CngProvider Provider = CngProvider.MicrosoftSoftwareKeyStorageProvider;

    // NCRYPT_SECURITY_DESCR_PROPERTY, set with DACL_SECURITY_INFORMATION: who may use the key.
    private const string SecurityDescriptorProperty = "Security Descr";
    private const CngPropertyOptions DaclSecurityInformation = (CngPropertyOptions)0x4;

    private const CngExportPolicies AnyExport = CngExportPolicies.AllowExport | CngExportPolicies.AllowPlaintextExport
        | CngExportPolicies.AllowArchiving | CngExportPolicies.AllowPlaintextArchiving;

    // NTE_EXISTS and NTE_BAD_KEYSET.
    private const int KeyExists = unchecked((int)0x8009000F);
    private const int NoKey = unchecked((int)0x80090016);

    private static readonly Regex Names = new(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);

    /// <summary>Whether the machine key store holds a key of this name that this account can see. A key only SYSTEM may
    /// use can look absent to another account; Create still refuses that name.</summary>
    public static bool Exists(string name)
    {
        CheckName(name);
        try
        {
            return CngKey.Exists(name, Provider, CngKeyOpenOptions.MachineKey | CngKeyOpenOptions.Silent);
        }
        catch (CryptographicException e)
        {
            throw new MachineKeyException($"The machine key store could not be searched for {name} ({MachineKeyException.Describe(e)}).");
        }
    }

    /// <summary>Makes a new key of this name in the machine key store, usable by SYSTEM only, and opens it. Refuses a
    /// name that already has a key, also one this account cannot see.</summary>
    public static IMachineKey Create(string name) => CreateFor(name, [new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null)]);

    /// <summary>Create, for the accounts given (tests add their own account, so they can open and delete the key).</summary>
    internal static IMachineKey CreateFor(string name, IReadOnlyList<SecurityIdentifier> accounts)
    {
        CheckName(name);
        var access = new RawSecurityDescriptor(SecurityDescriptor(accounts));
        var descriptor = new byte[access.BinaryLength];
        access.GetBinaryForm(descriptor, 0);
        var parameters = new CngKeyCreationParameters
        {
            Provider = Provider,
            // Not OverwriteExistingKey: a key of the name is never replaced.
            KeyCreationOptions = CngKeyCreationOptions.MachineKey,
            ExportPolicy = CngExportPolicies.None,
            KeyUsage = CngKeyUsages.Signing,
        };
        parameters.Parameters.Add(new CngProperty(SecurityDescriptorProperty, descriptor, DaclSecurityInformation));
        CngKey key;
        try
        {
            key = CngKey.Create(CngAlgorithm.ECDsaP256, name, parameters);
        }
        catch (CryptographicException e) when (e.HResult == KeyExists)
        {
            throw new MachineKeyException($"A machine key named {name} is in the machine key store already. It was left as it is: a new key would change the machine's identity.");
        }
        catch (CryptographicException e)
        {
            throw new MachineKeyException($"The machine key {name} could not be made ({MachineKeyException.Describe(e)}).");
        }
        return Use(name, key);
    }

    /// <summary>Opens the key of this name from the machine key store. Refuses a name without a key (it makes none), a
    /// key this account may not use, a key that is not ECDSA P-256 and a key that can be exported, and leaves the key as
    /// it is.</summary>
    public static IMachineKey Open(string name)
    {
        CheckName(name);
        CngKey key;
        try
        {
            key = CngKey.Open(name, Provider, CngKeyOpenOptions.MachineKey | CngKeyOpenOptions.Silent);
        }
        catch (CryptographicException e) when (e.HResult == NoKey)
        {
            throw new MachineKeyException($"There is no machine key named {name} in the machine key store that this account may use.");
        }
        catch (CryptographicException e)
        {
            throw new MachineKeyException($"The machine key {name} could not be opened ({MachineKeyException.Describe(e)}). It was left as it is.");
        }
        return Use(name, key);
    }

    /// <summary>The access list of a key: the accounts given, each with full use, and nothing inherited.</summary>
    internal static string SecurityDescriptor(IReadOnlyList<SecurityIdentifier> accounts) =>
        "D:P" + string.Concat(accounts.Select(a => $"(A;;GA;;;{a.Value})"));

    // Checks the key and hands it to EcdsaMachineKey, which signs with a copy of its handle; this handle is closed.
    private static IMachineKey Use(string name, CngKey key)
    {
        using (key)
        {
            ECDsaCng ecdsa;
            try
            {
                if (key.AlgorithmGroup != CngAlgorithmGroup.ECDsa) throw MachineKeyException.NotP256(name);
                if ((key.ExportPolicy & AnyExport) != 0)
                    throw new MachineKeyException($"The machine key {name} can be exported from the key store, and a machine key must not be. It was left as it is.");
                ecdsa = new ECDsaCng(key);
            }
            catch (CryptographicException e)
            {
                throw new MachineKeyException($"The machine key {name} could not be read ({MachineKeyException.Describe(e)}). It was left as it is.");
            }
            return new EcdsaMachineKey(ecdsa, name);
        }
    }

    private static void CheckName(string name)
    {
        ArgumentNullException.ThrowIfNull(name);
        if (!Names.IsMatch(name))
            throw new ArgumentException("A machine key name is 1 to 64 of A-Z a-z 0-9 . _ - and starts with a letter or a digit.", nameof(name));
    }
}
