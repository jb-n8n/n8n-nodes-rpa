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
/// Making a key and opening one are separate steps: Create never replaces a key and Open never makes one. Open refuses
/// a key that cannot be opened, is not protected exactly as Create protects a key (owner SYSTEM or Administrators, an
/// access list of its own with nothing inherited, use for SYSTEM only), is not ECDSA P-256 or can be exported. So a key
/// someone else put under the name first is not taken for the machine's. A refused key is left as it is, because a new
/// key would change the machine's identity without anyone deciding so. What this cannot stop: an administrator of the
/// machine can always reach a machine key (by taking ownership or running as SYSTEM).
/// </summary>
[SupportedOSPlatform("windows")]
public static class MachineKey
{
    internal static readonly CngProvider Provider = CngProvider.MicrosoftSoftwareKeyStorageProvider;

    // NCRYPT_SECURITY_DESCR_PROPERTY, with OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION: who owns the key
    // and who may use it.
    internal const string SecurityDescriptorProperty = "Security Descr";
    internal const CngPropertyOptions OwnerAndDacl = (CngPropertyOptions)(0x1 | 0x4);

    private const CngExportPolicies AnyExport = CngExportPolicies.AllowExport | CngExportPolicies.AllowPlaintextExport
        | CngExportPolicies.AllowArchiving | CngExportPolicies.AllowPlaintextArchiving;

    // NTE_EXISTS and NTE_BAD_KEYSET.
    private const int KeyExists = unchecked((int)0x8009000F);
    private const int NoKey = unchecked((int)0x80090016);

    private static readonly Regex Names = new(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);
    private static readonly SecurityIdentifier LocalSystem = new(WellKnownSidType.LocalSystemSid, null);
    private static readonly SecurityIdentifier Administrators = new(WellKnownSidType.BuiltinAdministratorsSid, null);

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

    /// <summary>Makes a new key of this name in the machine key store, owned by Administrators and usable by SYSTEM only,
    /// and opens it. Refuses a name that already has a key, also one this account cannot see.</summary>
    public static CreatedMachineKey Create(string name) => CreateFor(name, [LocalSystem]);

    /// <summary>Opens the key of this name from the machine key store. Refuses a name without a key (it makes none), a
    /// key this account may not use, a key not protected as Create protects it, a key that is not ECDSA P-256 and a key
    /// that can be exported, and leaves the key as it is.</summary>
    public static IMachineKey Open(string name) => OpenFor(name, [LocalSystem]);

    /// <summary>Create, for the accounts given (tests add their own account, so they can open and delete the key).</summary>
    internal static CreatedMachineKey CreateFor(string name, IReadOnlyList<SecurityIdentifier> accounts)
    {
        CheckName(name);
        var parameters = new CngKeyCreationParameters
        {
            Provider = Provider,
            // Not OverwriteExistingKey: a key of the name is never replaced.
            KeyCreationOptions = CngKeyCreationOptions.MachineKey,
            ExportPolicy = CngExportPolicies.None,
            KeyUsage = CngKeyUsages.Signing,
        };
        parameters.Parameters.Add(new CngProperty(SecurityDescriptorProperty, Binary(SecurityDescriptor(accounts)), OwnerAndDacl));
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
        // The handle Create gave is kept (Use works on a copy of it): it is the one that can remove the key again, also
        // when this account may not open a key only SYSTEM may use.
        IMachineKey used;
        try
        {
            using var handle = key.Handle;
            CngKey copy;
            try
            {
                copy = CngKey.Open(handle, CngKeyHandleOpenOptions.None);
            }
            catch (CryptographicException e)
            {
                throw new MachineKeyException($"The machine key {name} could not be read after it was made ({MachineKeyException.Describe(e)}).");
            }
            used = Use(name, copy, accounts);
        }
        catch
        {
            key.Dispose();
            throw;
        }
        return new CreatedMachineKey(name, used, key);
    }

    /// <summary>Open, accepting use by the accounts given (tests add their own account).</summary>
    internal static IMachineKey OpenFor(string name, IReadOnlyList<SecurityIdentifier> accounts)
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
        return Use(name, key, accounts);
    }

    /// <summary>The security descriptor of a key, as SDDL: owned by Administrators (an account that runs as SYSTEM or
    /// as an administrator may set that owner), the accounts given each with full use, and nothing inherited.</summary>
    internal static string SecurityDescriptor(IReadOnlyList<SecurityIdentifier> accounts) =>
        "O:BAD:P" + string.Concat(accounts.Select(a => $"(A;;GA;;;{a.Value})"));

    /// <summary>What is wrong with a key's owner and access list, measured against what SecurityDescriptor sets for the
    /// accounts; null when nothing is. The owner is SYSTEM or Administrators; the access list is there, protected (no
    /// entry from the folder), and holds only entries that allow use to one of the accounts. alsoOwner: one more account
    /// that may own it (the bot user, for a file the runner writes).</summary>
    internal static string? AccessProblem(RawSecurityDescriptor descriptor, IReadOnlyList<SecurityIdentifier> accounts, SecurityIdentifier? alsoOwner = null)
    {
        if (descriptor.Owner is not { } owner) return "it has no owner";
        if (owner != LocalSystem && owner != Administrators && owner != alsoOwner)
            return $"its owner is {owner.Value}, not SYSTEM or Administrators{(alsoOwner is null ? "" : $" or {alsoOwner.Value}")}";
        if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclPresent) == 0 || descriptor.DiscretionaryAcl is not { } dacl)
            return "it has no access list, so every account may use it";
        if ((descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0) return "its access list takes entries from the folder it is in";
        foreach (GenericAce ace in dacl)
        {
            if (ace is not CommonAce { AceQualifier: AceQualifier.AccessAllowed } allowed || (ace.AceFlags & AceFlags.Inherited) != 0)
                return "its access list has an entry of a kind the RPA Supervisor does not make";
            if (!accounts.Contains(allowed.SecurityIdentifier)) return $"its access list lets {allowed.SecurityIdentifier.Value} use it";
        }
        return null;
    }

    private static byte[] Binary(string sddl)
    {
        var descriptor = new RawSecurityDescriptor(sddl);
        var binary = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(binary, 0);
        return binary;
    }

    // Checks the key and hands it to EcdsaMachineKey, which signs with a copy of its handle; this handle is closed.
    private static IMachineKey Use(string name, CngKey key, IReadOnlyList<SecurityIdentifier> accounts)
    {
        using (key)
        {
            ECDsaCng ecdsa;
            try
            {
                var stored = key.GetProperty(SecurityDescriptorProperty, OwnerAndDacl).GetValue();
                var problem = stored is null ? "it has no security descriptor" : AccessProblem(new RawSecurityDescriptor(stored, 0), accounts);
                if (problem is not null)
                    throw new MachineKeyException($"The machine key {name} is not protected as the RPA Supervisor makes its keys: {problem}. It was left as it is.");
                if (key.AlgorithmGroup != CngAlgorithmGroup.ECDsa) throw MachineKeyException.NotP256(name);
                if ((key.ExportPolicy & AnyExport) != 0)
                    throw new MachineKeyException($"The machine key {name} can be exported from the key store, and a machine key must not be. It was left as it is.");
                ecdsa = new ECDsaCng(key);
            }
            catch (Exception e) when (e is CryptographicException or ArgumentException)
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

/// <summary>A key MachineKey.Create made: it signs as the key it is, and keeps the handle Create gave, with which the key
/// can be removed from the store again (Remove) when no enrollment uses it. That handle is the creator's: an
/// administrator's process can remove through it a key it may not open again by name.</summary>
[SupportedOSPlatform("windows")]
public sealed class CreatedMachineKey : IMachineKey
{
    private readonly IMachineKey _key;
    private readonly CngKey _stored;

    internal CreatedMachineKey(string name, IMachineKey key, CngKey stored)
    {
        Name = name;
        _key = key;
        _stored = stored;
    }

    /// <summary>The key's name in the machine key store.</summary>
    public string Name { get; }

    public string PublicKey => _key.PublicKey;

    public string Sign(string text) => _key.Sign(text);

    /// <summary>Removes the key from the machine key store; it signs nothing afterwards. Throws MachineKeyException that
    /// says why when the key store refuses (the key then stays where it is).</summary>
    public void Remove()
    {
        _key.Dispose();
        try
        {
            _stored.Delete();
        }
        catch (CryptographicException e)
        {
            throw new MachineKeyException($"The machine key {Name} could not be removed from the Windows key store ({MachineKeyException.Describe(e)}).");
        }
    }

    public void Dispose()
    {
        _key.Dispose();
        _stored.Dispose();
    }
}
