using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>A test that needs Windows; on any other system it is skipped. The desktop workflow's core-tests job (Linux)
/// leaves the Windows category out (--filter "Category!=Windows"); its windows job runs every test of the project and
/// fails when one was skipped.</summary>
public sealed class WindowsFactAttribute : FactAttribute
{
    public WindowsFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "needs Windows (the CNG machine key store)";
    }
}

/// <summary>The machine key in the Windows machine key store (Rpa.Supervisor's MachineKey, compiled into this project):
/// made and opened as separate steps, never exportable, owned by Administrators and usable by SYSTEM only, and a key
/// that is not right (also one someone else put under the name first) is refused and kept. Each test makes keys of its
/// own name and deletes them at the end, except a key only SYSTEM may use: this account cannot delete it, and it stays
/// in the store of the machine that ran the test (CI's machines are thrown away).</summary>
[Trait("Category", "Windows")]
[SupportedOSPlatform("windows")]
public sealed class MachineKeyWindowsTests : IDisposable
{
    private readonly List<string> _names = [];

    private static SecurityIdentifier LocalSystem => new(WellKnownSidType.LocalSystemSid, null);

    private static SecurityIdentifier Administrators => new(WellKnownSidType.BuiltinAdministratorsSid, null);

    private static SecurityIdentifier ThisAccount => WindowsIdentity.GetCurrent().User!;

    // The accounts of a test key: SYSTEM, as for the service, and this account, so the test can open and delete it.
    private static IReadOnlyList<SecurityIdentifier> Accounts => [LocalSystem, ThisAccount];

    private static string MachineText() => ControlSignatures.MachineText("rpa.example.com:443", "i8AdfsWD1_s4V5Rk6lEhRg",
        "aa0cd311e9453e1fb9b9e14fda1ab4aa2d5858c2a9488a95be640274f3f8afa2");

    private string NewName()
    {
        var name = $"rpa-test-{Guid.NewGuid():N}";
        _names.Add(name);
        return name;
    }

    private static IMachineKey CreateForThisAccount(string name) => MachineKey.CreateFor(name, Accounts);

    private static IMachineKey OpenForThisAccount(string name) => MachineKey.OpenFor(name, Accounts);

    private static CngKey OpenStored(string name) => CngKey.Open(name, MachineKey.Provider, CngKeyOpenOptions.MachineKey);

    /// <summary>Makes a key without MachineKey, as another program could: by default with the security descriptor
    /// MachineKey.CreateFor sets for this account, so only what a test changes differs.</summary>
    private static void CreateStored(string name, CngAlgorithm algorithm, CngExportPolicies export, string? sddl = null)
    {
        var descriptor = new RawSecurityDescriptor(sddl ?? MachineKey.SecurityDescriptor(Accounts));
        var binary = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(binary, 0);
        var parameters = new CngKeyCreationParameters
        {
            Provider = MachineKey.Provider,
            KeyCreationOptions = CngKeyCreationOptions.MachineKey,
            ExportPolicy = export,
        };
        parameters.Parameters.Add(new CngProperty(MachineKey.SecurityDescriptorProperty, binary, MachineKey.OwnerAndDacl));
        using (CngKey.Create(algorithm, name, parameters))
        {
        }
    }

    private static RawSecurityDescriptor StoredDescriptor(string name)
    {
        using var stored = OpenStored(name);
        return new RawSecurityDescriptor(stored.GetProperty(MachineKey.SecurityDescriptorProperty, MachineKey.OwnerAndDacl).GetValue()!, 0);
    }

    private static string StoredPublicKey(string name)
    {
        using var stored = OpenStored(name);
        using var ecdsa = new ECDsaCng(stored);
        return Convert.ToHexString(ecdsa.ExportSubjectPublicKeyInfo());
    }

    public void Dispose()
    {
        foreach (var name in _names)
        {
            try
            {
                if (!CngKey.Exists(name, MachineKey.Provider, CngKeyOpenOptions.MachineKey)) continue;
                OpenStored(name).Delete();
            }
            catch (CryptographicException)
            {
                // A key only SYSTEM may use (see the class).
            }
        }
    }

    [WindowsFact]
    public void Create_makes_a_non_exportable_ECDSA_P256_machine_key_that_signs_in_the_protocol_form()
    {
        var name = NewName();
        using var key = CreateForThisAccount(name);

        var text = MachineText();
        var signature = key.Sign(text);
        Assert.Matches("^[A-Za-z0-9_-]{86}$", signature);
        Assert.True(ControlSignatures.Verify(key.PublicKey, text, signature));

        Assert.True(CngKey.Exists(name, MachineKey.Provider, CngKeyOpenOptions.MachineKey));
        Assert.False(CngKey.Exists(name, MachineKey.Provider, CngKeyOpenOptions.UserKey));
        using var stored = OpenStored(name);
        Assert.True(stored.IsMachineKey);
        Assert.Equal(CngAlgorithmGroup.ECDsa, stored.AlgorithmGroup);
        Assert.Equal(256, stored.KeySize);
        Assert.Equal(CngExportPolicies.None, stored.ExportPolicy);
    }

    [WindowsFact]
    public void A_key_the_supervisor_made_opens_again_after_a_restart_with_the_same_public_key()
    {
        var name = NewName();
        var text = MachineText();
        string publicKey;
        string first;
        using (var created = CreateForThisAccount(name))
        {
            publicKey = created.PublicKey;
            first = created.Sign(text);
        }

        Assert.True(MachineKey.Exists(name));
        using var reopened = OpenForThisAccount(name);

        Assert.Equal(publicKey, reopened.PublicKey);
        Assert.True(ControlSignatures.Verify(publicKey, text, reopened.Sign(text)));
        Assert.True(ControlSignatures.Verify(reopened.PublicKey, text, first));
    }

    [WindowsFact]
    public void The_private_key_cannot_be_exported()
    {
        var name = NewName();
        using (CreateForThisAccount(name))
        {
        }

        using var stored = OpenStored(name);
        Assert.Equal(CngExportPolicies.None, stored.ExportPolicy);
        Assert.ThrowsAny<CryptographicException>(() => stored.Export(CngKeyBlobFormat.EccPrivateBlob));
        Assert.ThrowsAny<CryptographicException>(() => stored.Export(CngKeyBlobFormat.Pkcs8PrivateBlob));
        using var ecdsa = new ECDsaCng(stored);
        Assert.ThrowsAny<CryptographicException>(() => ecdsa.ExportParameters(true));
        Assert.ThrowsAny<CryptographicException>(() => ecdsa.ExportECPrivateKey());
        Assert.ThrowsAny<CryptographicException>(() => ecdsa.ExportPkcs8PrivateKey());
        // Its public half is what the protocol sends, and can be read.
        Assert.Equal(91, ecdsa.ExportSubjectPublicKeyInfo().Length);
    }

    [WindowsFact]
    public void A_key_made_for_the_service_can_be_used_by_SYSTEM_only()
    {
        Assert.False(WindowsIdentity.GetCurrent().IsSystem, "this test needs an account other than SYSTEM");
        var name = NewName();
        using (var created = MachineKey.Create(name))
        {
            var text = MachineText();
            Assert.True(ControlSignatures.Verify(created.PublicKey, text, created.Sign(text)));
        }

        // This account (an administrator on CI) may not open it, and making it again does not replace it.
        var opened = Assert.Throws<MachineKeyException>(() => MachineKey.Open(name));
        Assert.Contains(name, opened.Message, StringComparison.Ordinal);
        Assert.Throws<MachineKeyException>(() => MachineKey.Create(name));
    }

    [WindowsFact]
    public void A_key_made_is_removed_again_through_the_handle_that_made_it()
    {
        var name = NewName();
        using var made = MachineKey.CreateFor(name, Accounts);
        var text = MachineText();
        Assert.True(ControlSignatures.Verify(made.PublicKey, text, made.Sign(text)));

        made.Remove();

        Assert.ThrowsAny<CryptographicException>(() => OpenStored(name));
        Assert.Throws<ObjectDisposedException>(() => made.Sign(text));
    }

    // rpa enroll removes the key a refused enrollment made. A key only SYSTEM may use is removed through the handle
    // that made it, or the key store refuses and says so; never said to be removed while it is still there.
    [WindowsFact]
    public void A_key_made_for_the_service_is_removed_again_or_said_to_stay()
    {
        Assert.False(WindowsIdentity.GetCurrent().IsSystem, "this test needs an account other than SYSTEM");
        var name = NewName();
        var removed = false;
        using (var made = MachineKey.Create(name))
        {
            try
            {
                made.Remove();
                removed = true;
            }
            catch (MachineKeyException e)
            {
                Assert.StartsWith($"The machine key {name} could not be removed from the Windows key store (", e.Message, StringComparison.Ordinal);
            }
        }

        if (removed)
        {
            // The name is free again: Create refuses a name that has a key, also one this account cannot see.
            using var again = MachineKey.Create(name);
            again.Remove();
        }
        else
        {
            Assert.Throws<MachineKeyException>(() => MachineKey.Create(name));
        }
    }

    [WindowsFact]
    public void The_stored_key_has_the_owner_and_exactly_the_accounts_it_was_made_for()
    {
        var name = NewName();
        using (CreateForThisAccount(name))
        {
        }

        var descriptor = StoredDescriptor(name);
        Assert.Equal(Administrators, descriptor.Owner);
        Assert.True((descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0);
        var aces = descriptor.DiscretionaryAcl!.Cast<GenericAce>().ToList();
        Assert.All(aces, ace => Assert.Equal(AceQualifier.AccessAllowed, Assert.IsType<CommonAce>(ace).AceQualifier));
        Assert.Equal(
            new[] { LocalSystem.Value, ThisAccount.Value }.Order(StringComparer.Ordinal),
            aces.Select(ace => ((CommonAce)ace).SecurityIdentifier.Value).Order(StringComparer.Ordinal));
        Assert.Null(MachineKey.AccessProblem(descriptor, Accounts));
    }

    [WindowsFact]
    public void The_descriptor_Create_sets_for_the_service_passes_its_own_check_and_no_other_account()
    {
        var service = MachineKey.SecurityDescriptor([LocalSystem]);

        Assert.Equal("O:BAD:P(A;;GA;;;S-1-5-18)", service);
        Assert.Null(MachineKey.AccessProblem(new RawSecurityDescriptor(service), [LocalSystem]));
        Assert.Equal($"its access list lets {ThisAccount.Value} use it",
            MachineKey.AccessProblem(new RawSecurityDescriptor(MachineKey.SecurityDescriptor(Accounts)), [LocalSystem]));
        Assert.Null(MachineKey.AccessProblem(new RawSecurityDescriptor("O:SYD:P(A;;GA;;;SY)"), [LocalSystem]));
        Assert.Equal("it has no access list, so every account may use it",
            MachineKey.AccessProblem(new RawSecurityDescriptor("O:BA"), [LocalSystem]));
        Assert.Equal("its access list has an entry of a kind the RPA Supervisor does not make",
            MachineKey.AccessProblem(new RawSecurityDescriptor("O:BAD:P(A;;GA;;;SY)(D;;GA;;;WD)"), [LocalSystem]));
        Assert.Equal("its access list has an entry of a kind the RPA Supervisor does not make",
            MachineKey.AccessProblem(new RawSecurityDescriptor("O:BAD:P(A;ID;GA;;;SY)"), [LocalSystem]));
    }

    [WindowsFact]
    public void Open_refuses_a_key_open_to_another_account_unprotected_or_owned_by_another_and_keeps_it()
    {
        var me = ThisAccount.Value;
        var extra = NewName();
        CreateStored(extra, CngAlgorithm.ECDsaP256, CngExportPolicies.None, $"O:BAD:P(A;;GA;;;SY)(A;;GA;;;{me})(A;;GA;;;BU)");
        var unprotected = NewName();
        CreateStored(unprotected, CngAlgorithm.ECDsaP256, CngExportPolicies.None, $"O:BAD:(A;;GA;;;SY)(A;;GA;;;{me})");
        var owned = NewName();
        CreateStored(owned, CngAlgorithm.ECDsaP256, CngExportPolicies.None, $"O:{me}D:P(A;;GA;;;SY)(A;;GA;;;{me})");
        var before = new[] { extra, unprotected, owned }.ToDictionary(n => n, StoredPublicKey);

        var e = Assert.Throws<MachineKeyException>(() => OpenForThisAccount(extra));
        Assert.Equal($"The machine key {extra} is not protected as the RPA Supervisor makes its keys: its access list lets S-1-5-32-545 use it. It was left as it is.", e.Message);
        e = Assert.Throws<MachineKeyException>(() => OpenForThisAccount(unprotected));
        Assert.Equal($"The machine key {unprotected} is not protected as the RPA Supervisor makes its keys: its access list takes entries from the folder it is in. It was left as it is.", e.Message);
        e = Assert.Throws<MachineKeyException>(() => OpenForThisAccount(owned));
        Assert.Equal($"The machine key {owned} is not protected as the RPA Supervisor makes its keys: its owner is {me}, not SYSTEM or Administrators. It was left as it is.", e.Message);

        // Neither deleted nor replaced, and its access list as it was.
        foreach (var (name, publicKey) in before) Assert.Equal(publicKey, StoredPublicKey(name));
        Assert.Contains(StoredDescriptor(extra).DiscretionaryAcl!.Cast<GenericAce>(),
            ace => ace is CommonAce c && c.SecurityIdentifier.Value == "S-1-5-32-545");
        Assert.Equal(ThisAccount, StoredDescriptor(owned).Owner);
    }

    [WindowsFact]
    public void Create_refuses_a_name_that_has_a_key_and_keeps_that_key()
    {
        var name = NewName();
        string publicKey;
        using (var created = CreateForThisAccount(name)) publicKey = created.PublicKey;

        var e = Assert.Throws<MachineKeyException>(() => MachineKey.Create(name));
        Assert.Equal($"A machine key named {name} is in the machine key store already. It was left as it is: a new key would change the machine's identity.", e.Message);

        using var reopened = OpenForThisAccount(name);
        Assert.Equal(publicKey, reopened.PublicKey);
    }

    [WindowsFact]
    public void Open_refuses_a_key_of_another_curve_or_algorithm_and_keeps_it()
    {
        var p384 = NewName();
        CreateStored(p384, CngAlgorithm.ECDsaP384, CngExportPolicies.None);
        var rsa = NewName();
        CreateStored(rsa, CngAlgorithm.Rsa, CngExportPolicies.None);
        var ecdh = NewName();
        CreateStored(ecdh, CngAlgorithm.ECDiffieHellmanP256, CngExportPolicies.None);

        foreach (var name in new[] { p384, rsa, ecdh })
        {
            var e = Assert.Throws<MachineKeyException>(() => OpenForThisAccount(name));
            Assert.Equal($"The machine key {name} is not an ECDSA P-256 key, the only kind RPA Control accepts. It was left as it is.", e.Message);
        }

        using (var stored = OpenStored(p384)) Assert.Equal(384, stored.KeySize);
        using (var stored = OpenStored(rsa)) Assert.Equal(CngAlgorithmGroup.Rsa, stored.AlgorithmGroup);
        using (var stored = OpenStored(ecdh)) Assert.Equal(CngAlgorithmGroup.ECDiffieHellman, stored.AlgorithmGroup);
    }

    [WindowsFact]
    public void Open_refuses_an_exportable_key_and_keeps_it()
    {
        var exportable = NewName();
        CreateStored(exportable, CngAlgorithm.ECDsaP256, CngExportPolicies.AllowExport);
        var plaintext = NewName();
        CreateStored(plaintext, CngAlgorithm.ECDsaP256, CngExportPolicies.AllowPlaintextExport);

        foreach (var name in new[] { exportable, plaintext })
        {
            var e = Assert.Throws<MachineKeyException>(() => OpenForThisAccount(name));
            Assert.Equal($"The machine key {name} can be exported from the key store, and a machine key must not be. It was left as it is.", e.Message);
        }

        using (var stored = OpenStored(exportable)) Assert.Equal(CngExportPolicies.AllowExport, stored.ExportPolicy);
        using (var stored = OpenStored(plaintext)) Assert.Equal(CngExportPolicies.AllowPlaintextExport, stored.ExportPolicy);
    }

    [WindowsFact]
    public void Open_refuses_a_name_without_a_key_and_makes_none()
    {
        var name = NewName();

        Assert.False(MachineKey.Exists(name));
        var e = Assert.Throws<MachineKeyException>(() => MachineKey.Open(name));

        Assert.Equal($"There is no machine key named {name} in the machine key store that this account may use.", e.Message);
        Assert.False(MachineKey.Exists(name));
    }

    [WindowsFact]
    public void A_key_name_outside_the_format_is_refused()
    {
        foreach (var name in new[] { "", " ", "-key", ".key", "a b", "a\\b", "a/b", "../key", "key\n", "kéy", new string('k', 65) })
        {
            Assert.Throws<ArgumentException>(() => MachineKey.Create(name));
            Assert.Throws<ArgumentException>(() => MachineKey.Open(name));
            Assert.Throws<ArgumentException>(() => MachineKey.Exists(name));
        }
        Assert.False(MachineKey.Exists(new string('k', 64)));
    }
}
