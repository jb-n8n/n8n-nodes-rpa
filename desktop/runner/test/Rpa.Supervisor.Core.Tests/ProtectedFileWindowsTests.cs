using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>A theory that needs Windows; on any other system it is skipped (as WindowsFact).</summary>
public sealed class WindowsTheoryAttribute : TheoryAttribute
{
    public WindowsTheoryAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "needs Windows (file access lists)";
    }
}

/// <summary>connection.json as rpa enroll writes it and the RPA Supervisor reads it (Rpa.Supervisor's ProtectedFile,
/// compiled into this project): written for SYSTEM and Administrators only, also when someone else made a file of the
/// name first, and read only when nobody else may change it. Each test works in a folder of its own under the temporary
/// folder and removes it at the end.</summary>
[Trait("Category", "Windows")]
[SupportedOSPlatform("windows")]
public sealed class ProtectedFileWindowsTests : IDisposable
{
    private const string Settings = """{"url":"https://rpa.example.com","machineId":"i8AdfsWD1_s4V5Rk6lEhRg","keyName":"rpa-machine-0a1b2c3d"}""";

    private readonly string _folder = Path.Combine(Path.GetTempPath(), $"rpa-test-{Guid.NewGuid():N}");

    public ProtectedFileWindowsTests()
    {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(_folder);
    }

    public void Dispose()
    {
        if (Directory.Exists(_folder)) Directory.Delete(_folder, recursive: true);
    }

    private string Target => Path.Combine(_folder, "connection.json");

    private static string ThisAccount => WindowsIdentity.GetCurrent().User!.Value;

    // What another account could leave there: owned by it, and it may change the file.
    private static string SomeoneElses => $"O:{ThisAccount}D:P(A;;FA;;;{ThisAccount})(A;;FA;;;SY)(A;;FA;;;BA)";

    // A DACL given unprotected ("D:(") is made protected at the create (Windows stores a DACL given there as it is)
    // and then unprotected, so the file takes the entries of the folder as any file made there without its own would.
    private static void Plant(string path, string sddl, string text)
    {
        var inherits = sddl.Contains("D:(", StringComparison.Ordinal);
        var security = new FileSecurity();
        security.SetSecurityDescriptorSddlForm(inherits ? sddl.Replace("D:(", "D:P(", StringComparison.Ordinal) : sddl);
        using (var stream = new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.FullControl, FileShare.None, 4096, FileOptions.None, security))
        {
            var bytes = System.Text.Encoding.UTF8.GetBytes(text);
            stream.Write(bytes, 0, bytes.Length);
        }
        if (!inherits) return;
        var file = new FileInfo(path);
        var stored = file.GetAccessControl(AccessControlSections.Access);
        stored.SetAccessRuleProtection(isProtected: false, preserveInheritance: true);
        file.SetAccessControl(stored);
    }

    // Files beside the target whose name starts with it (a temporary file, the one planted).
    private string[] Leftovers() =>
        Directory.GetFiles(_folder).Where(f => Path.GetFileName(f).StartsWith("connection.json.", StringComparison.Ordinal)).ToArray();

    private static RawSecurityDescriptor Descriptor(string path) =>
        new(new FileInfo(path).GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access).GetSecurityDescriptorBinaryForm(), 0);

    // Owned by Administrators, nothing inherited, and exactly SYSTEM and Administrators allowed.
    private static void AssertProtected(string path)
    {
        var descriptor = Descriptor(path);
        Assert.Equal(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), descriptor.Owner);
        Assert.True((descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0, "the access list takes entries from the folder");
        var entries = descriptor.DiscretionaryAcl!.Cast<GenericAce>()
            .Select(a => a is CommonAce { AceQualifier: AceQualifier.AccessAllowed } c && (a.AceFlags & AceFlags.Inherited) == 0 ? c.SecurityIdentifier.Value : $"other:{a.AceType}")
            .Order(StringComparer.Ordinal).ToArray();
        Assert.Equal(new[] { "S-1-5-18", "S-1-5-32-544" }, entries);
    }

    [WindowsFact]
    public void Write_never_takes_over_a_temporary_file_someone_else_made_first()
    {
        // The fixed name an earlier version wrote through: whoever made it kept its owner and access list.
        var planted = Target + ".new";
        Plant(planted, SomeoneElses, "someone else's");

        ProtectedFile.Write(Target, Settings);

        AssertProtected(Target);
        Assert.Equal(Settings, File.ReadAllText(Target));
        Assert.Equal("someone else's", File.ReadAllText(planted));
        Assert.Equal(new[] { planted }, Leftovers());
    }

    [WindowsFact]
    public void Write_replaces_a_connection_json_someone_else_made_with_a_protected_one()
    {
        Plant(Target, SomeoneElses, """{"url":"https://elsewhere.example.com"}""");

        ProtectedFile.Write(Target, Settings);

        AssertProtected(Target);
        Assert.Equal(Settings, File.ReadAllText(Target));
        Assert.Empty(Leftovers());
    }

    [WindowsFact]
    public void Read_takes_the_file_Write_made()
    {
        ProtectedFile.Write(Target, Settings);

        Assert.Equal(Settings, ProtectedFile.Read(Target));
    }

    // {me} is this account's SID.
    [WindowsTheory]
    [InlineData("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;BU)", "its access list lets S-1-5-32-545 use it")]
    [InlineData("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{me})", "its access list lets {me} use it")]
    [InlineData("O:BAD:(A;;FA;;;SY)(A;;FA;;;BA)", "its access list takes entries from the folder it is in")]
    [InlineData("O:{me}D:P(A;;FA;;;SY)(A;;FA;;;BA)", "its owner is {me}, not SYSTEM or Administrators")]
    [InlineData("O:BAD:P(D;;FA;;;BG)(A;;FA;;;SY)(A;;FA;;;BA)", "its access list has an entry of a kind the RPA Supervisor does not make")]
    public void Read_refuses_a_file_another_account_may_change_and_keeps_it(string sddl, string problem)
    {
        sddl = sddl.Replace("{me}", ThisAccount, StringComparison.Ordinal);
        problem = problem.Replace("{me}", ThisAccount, StringComparison.Ordinal);
        var path = Path.Combine(_folder, "connection.json");
        Plant(path, sddl, Settings);
        var planted = Descriptor(path).GetSddlForm(AccessControlSections.Owner | AccessControlSections.Access);

        var refused = Record.Exception(() => ProtectedFile.Read(path));

        Assert.True(refused is InvalidDataException, $"a file planted as {sddl} and stored as {planted} was read ({refused?.GetType().Name})");
        Assert.Contains(problem, refused!.Message);
        Assert.DoesNotContain("rpa.example.com", refused.Message);
        Assert.True(File.Exists(path), "the file was removed");
    }

    [WindowsFact]
    public void The_file_is_written_beside_the_target_under_a_new_name_each_time()
    {
        // A name nobody can know before: two writes leave no temporary file, and a planted one of the old fixed name is
        // never touched (above). Here: the target written twice is protected both times.
        ProtectedFile.Write(Target, Settings);
        ProtectedFile.Write(Target, Settings + " ");

        AssertProtected(Target);
        Assert.Equal(Settings + " ", File.ReadAllText(Target));
        Assert.Empty(Leftovers());
    }

    // As Rpa.Runner.Windows' WindowsPathSecurity.WritePrivateFile writes the runner's certificate fingerprint: owned by
    // the runner's user (here this account, standing for the bot user), nothing inherited.
    private static string AsTheRunnerWritesIt => $"O:{ThisAccount}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{ThisAccount})";

    private static SecurityIdentifier BotUser => new(ThisAccount);

    [WindowsFact]
    public void A_file_the_runner_wrote_for_the_bot_user_is_read()
    {
        var path = Path.Combine(_folder, "runner-certificate.sha256");
        Plant(path, AsTheRunnerWritesIt, "AB:CD");

        Assert.Equal("AB:CD", ProtectedFile.ReadForBotUser(path, BotUser));
    }

    // {me} is this account's SID, the bot user here.
    [WindowsTheory]
    [InlineData("O:{me}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{me})(A;;FR;;;BU)", "its access list lets S-1-5-32-545 use it")]
    [InlineData("O:{me}D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{me})", "its access list takes entries from the folder it is in")]
    [InlineData("O:{me}D:P(D;;FA;;;BG)(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{me})", "its access list has an entry of a kind the RPA Supervisor does not make")]
    public void A_file_for_the_bot_user_that_another_account_may_change_is_not_read(string sddl, string problem)
    {
        sddl = sddl.Replace("{me}", ThisAccount, StringComparison.Ordinal);
        var path = Path.Combine(_folder, "runner-certificate.sha256");
        Plant(path, sddl, "AB:CD");
        var planted = Descriptor(path).GetSddlForm(AccessControlSections.Owner | AccessControlSections.Access);

        var refused = Record.Exception(() => ProtectedFile.ReadForBotUser(path, BotUser));

        Assert.True(refused is InvalidDataException, $"a file planted as {sddl} and stored as {planted} was read ({refused?.GetType().Name})");
        Assert.Contains(problem, refused!.Message);
        Assert.DoesNotContain("AB:CD", refused.Message);
    }

    [WindowsFact]
    public void A_file_the_runner_wrote_is_not_read_for_another_bot_user()
    {
        var path = Path.Combine(_folder, "runner-certificate.sha256");
        Plant(path, AsTheRunnerWritesIt, "AB:CD");
        var someoneElse = new SecurityIdentifier(WellKnownSidType.BuiltinGuestsSid, null);

        var refused = Assert.Throws<InvalidDataException>(() => ProtectedFile.ReadForBotUser(path, someoneElse));

        Assert.Contains($"its owner is {ThisAccount}, not SYSTEM or Administrators or S-1-5-32-546", refused.Message);
    }
}
