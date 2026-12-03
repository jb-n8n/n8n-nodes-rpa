using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor.Core.Tests;

/// <summary>The RPA Supervisor's own files (Rpa.Supervisor's SupervisorFiles, compiled into this project): its log is
/// written only in a folder as the installer makes it and never through a link, and connection.json, the runner's
/// token and its certificate fingerprint are read only through the protected reads. Each test works in a folder of its
/// own under the temporary folder and removes it at the end.</summary>
[Trait("Category", "Windows")]
[SupportedOSPlatform("windows")]
public sealed class SupervisorFilesWindowsTests : IDisposable
{
    private const string Settings = """{"url":"https://rpa.example.com","machineId":"i8AdfsWD1_s4V5Rk6lEhRg","keyName":"rpa-machine-0a1b2c3d"}""";
    private const string FileText = "SampleTextOfTheFile";

    private static readonly SecurityIdentifier Administrators = new(WellKnownSidType.BuiltinAdministratorsSid, null);

    private readonly string _folder = Path.Combine(Path.GetTempPath(), $"rpa-test-{Guid.NewGuid():N}");
    private readonly RecordingLog _log = new();

    public SupervisorFilesWindowsTests()
    {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(_folder);
    }

    public void Dispose()
    {
        if (Directory.Exists(_folder)) Directory.Delete(_folder, recursive: true);
    }

    private static string Me => ProtectedFileWindowsTests.ThisAccount;

    // A folder under the test's folder, owned by owner.
    private string Folder(string name, SecurityIdentifier owner)
    {
        var info = Directory.CreateDirectory(Path.Combine(_folder, name));
        var security = new DirectorySecurity();
        security.SetOwner(owner);
        info.SetAccessControl(security);
        return info.FullName;
    }

    private static string LogIn(string folder) => Path.Combine(folder, SupervisorFiles.LogFileName);

    // ---- the log

    [WindowsFact]
    public void The_log_is_written_in_a_folder_SYSTEM_or_Administrators_own()
    {
        var folder = Folder("supervisor", Administrators);

        SupervisorFiles.Log(folder, TimeProvider.System).Info("enrolled");

        Assert.Null(SupervisorFiles.FolderProblem(folder));
        Assert.EndsWith($"INFO enrolled{Environment.NewLine}", File.ReadAllText(LogIn(folder)), StringComparison.Ordinal);
    }

    [WindowsFact]
    public void A_folder_another_account_owns_gets_no_log()
    {
        var folder = Folder("supervisor", new SecurityIdentifier(Me));

        var log = SupervisorFiles.Log(folder, TimeProvider.System);
        log.Info("enrolled");
        log.Failure(null, "refused");

        Assert.Contains("not by SYSTEM or Administrators", SupervisorFiles.FolderProblem(folder), StringComparison.Ordinal);
        Assert.Empty(Directory.GetFileSystemEntries(folder));
    }

    [WindowsFact]
    public void A_folder_that_is_a_link_gets_no_log_and_nothing_is_written_where_it_leads()
    {
        var elsewhere = Folder("elsewhere", Administrators);
        var link = Path.Combine(_folder, "supervisor");
        Directory.CreateSymbolicLink(link, elsewhere);

        var log = SupervisorFiles.Log(link, TimeProvider.System);
        log.Info("enrolled");
        log.Failure(null, "refused");

        Assert.Contains("is a link (a reparse point)", SupervisorFiles.FolderProblem(link), StringComparison.Ordinal);
        Assert.Empty(Directory.GetFileSystemEntries(elsewhere));
    }

    [WindowsFact]
    public void A_missing_folder_gets_no_log()
    {
        var folder = Path.Combine(_folder, "supervisor");

        SupervisorFiles.Log(folder, TimeProvider.System).Info("enrolled");

        Assert.Contains("is missing", SupervisorFiles.FolderProblem(folder), StringComparison.Ordinal);
        Assert.False(Directory.Exists(folder), "a folder was made");
    }

    [WindowsFact]
    public void A_link_at_the_logs_name_is_not_followed()
    {
        var folder = Folder("supervisor", Administrators);
        var elsewhere = Path.Combine(_folder, "elsewhere.txt");
        File.WriteAllText(elsewhere, FileText);
        File.CreateSymbolicLink(LogIn(folder), elsewhere);

        var log = SupervisorFiles.Log(folder, TimeProvider.System);
        log.Info("enrolled");
        log.Failure(null, "refused");

        Assert.Equal(FileText, File.ReadAllText(elsewhere));
    }

    // ---- the files the service reads

    [WindowsFact]
    public void Connection_json_is_read_only_when_SYSTEM_and_Administrators_alone_may_change_it()
    {
        var path = Path.Combine(_folder, ConnectionFile.FileName);
        ProtectedFile.Write(path, Settings);
        Assert.Equal("i8AdfsWD1_s4V5Rk6lEhRg", SupervisorFiles.ReadConnection(path).MachineId);

        var planted = Path.Combine(Folder("planted", Administrators), ConnectionFile.FileName);
        ProtectedFileWindowsTests.Plant(planted, $"O:{Me}D:P(A;;FA;;;{Me})(A;;FA;;;SY)(A;;FA;;;BA)", Settings);

        var refused = Assert.Throws<InvalidDataException>(() => SupervisorFiles.ReadConnection(planted));
        Assert.Contains("is not protected as rpa enroll writes it", refused.Message, StringComparison.Ordinal);
    }

    [WindowsTheory]
    [InlineData(false)]
    [InlineData(true)]
    public void The_runners_token_is_read_only_as_the_installer_protects_it(bool usersMayRead)
    {
        ProtectedFileWindowsTests.Plant(Path.Combine(_folder, SupervisorFiles.TokenFileName),
            ProtectedFileWindowsTests.AsTheInstallerWritesIt + (usersMayRead ? "(A;;FR;;;BU)" : ""), FileText);

        var read = SupervisorFiles.RunnerToken(_folder, ProtectedFileWindowsTests.BotUser, _log)();

        if (!usersMayRead)
        {
            Assert.Equal(FileText, read);
            Assert.Empty(_log.Failures);
            return;
        }
        Assert.Null(read);
        var line = Assert.Single(_log.Failures).Message;
        Assert.Contains("is not protected as the installer writes it", line, StringComparison.Ordinal);
        Assert.DoesNotContain(FileText, line, StringComparison.Ordinal);
    }

    [WindowsTheory]
    [InlineData(false)]
    [InlineData(true)]
    public void The_runners_fingerprint_is_read_only_as_the_runner_protects_it(bool usersMayRead)
    {
        ProtectedFileWindowsTests.Plant(Path.Combine(_folder, SupervisorFiles.FingerprintFileName),
            $"O:{Me}D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{Me})" + (usersMayRead ? "(A;;FR;;;BU)" : ""), FileText);

        var read = SupervisorFiles.RunnerFingerprint(_folder, ProtectedFileWindowsTests.BotUser, _log)();

        if (!usersMayRead)
        {
            Assert.Equal(FileText, read);
            Assert.Empty(_log.Failures);
            return;
        }
        Assert.Null(read);
        var line = Assert.Single(_log.Failures).Message;
        Assert.Contains("is not protected as the runner writes it", line, StringComparison.Ordinal);
        Assert.DoesNotContain(FileText, line, StringComparison.Ordinal);
    }

    [WindowsFact]
    public void Without_a_bot_user_the_runners_files_are_not_read()
    {
        ProtectedFileWindowsTests.Plant(Path.Combine(_folder, SupervisorFiles.TokenFileName), ProtectedFileWindowsTests.AsTheInstallerWritesIt, FileText);

        Assert.Null(SupervisorFiles.RunnerToken(_folder, (SecurityIdentifier?)null, _log)());
        Assert.Contains("names no account of this machine or its domain that Windows can find now, so the runner's token is not trusted", Assert.Single(_log.Failures).Message, StringComparison.Ordinal);
    }
}
