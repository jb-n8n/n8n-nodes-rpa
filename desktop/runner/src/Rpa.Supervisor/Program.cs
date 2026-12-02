using System.Security.AccessControl;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

internal static class Program
{
    /// <summary>The argument that starts the Remote Desktop host; only the service starts it.</summary>
    internal const string RdpHostMode = "rdp-host";

    /// <summary>The command that enrolls the machine with RPA Control (rpa enroll runs it).</summary>
    internal const string EnrollMode = "enroll";

    // STA: the Remote Desktop host holds an ActiveX control.
    [STAThread]
    private static int Main(string[] args)
    {
        switch (args)
        {
            case [RdpHostMode]:
                return RdpHostWindow.Run();
            case [EnrollMode, .. var rest]:
                return Enroll(rest);
            case [] when !Environment.UserInteractive:
                try
                {
                    ServiceBase.Run(new SupervisorService());
                }
                catch (StartRefused)
                {
                    // ServiceBase.Run throws again what OnStart threw; the service has logged it once already.
                    return 1;
                }
                return 0;
            default:
                Console.Error.WriteLine(
                    $"RpaSupervisor.exe runs as the Windows service \"{SupervisorService.Name}\", which the installer registers; start it with: sc.exe start \"{SupervisorService.Name}\"");
                return 2;
        }
    }

    /// <summary>
    /// enroll --url &lt;RPA Control's URL&gt; [--name &lt;machine name&gt;], the enrollment token as one line on standard input
    /// (never an argument). Makes a new machine key (MachineKey.Create, a new key name each time, so an earlier key is
    /// never replaced), enrolls it (Enrollment), writes connection.json (SYSTEM and Administrators only) and sets
    /// install.json's connection to outbound. Exit 0 when enrolled, 1 when it did not go through, 2 for wrong arguments.
    /// </summary>
    private static int Enroll(string[] args)
    {
        string? url = null;
        string? name = null;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--url" when i + 1 < args.Length && url is null:
                    url = args[++i];
                    break;
                case "--name" when i + 1 < args.Length && name is null:
                    name = args[++i];
                    break;
                default:
                    return Usage();
            }
        }
        if (url is null) return Usage();
        if (!Console.IsInputRedirected)
        {
            Console.Error.WriteLine("Give the enrollment token on standard input: rpa enroll asks for it.");
            return 2;
        }
        var token = Console.In.ReadLine()?.Trim() ?? "";
        name ??= Environment.MachineName;
        if (!ControlFormats.Matches("name", name))
        {
            Console.Error.WriteLine("A machine name is 1 to 63 of A-Z a-z 0-9 . _ - and starts with a letter or a digit: give one with -Name.");
            return 2;
        }
        Uri service;
        try
        {
            ControlSignatures.AudienceOf(url);
            service = new Uri(url);
        }
        catch (Exception e) when (e is ControlProtocolException or UriFormatException)
        {
            Console.Error.WriteLine("RPA Control's URL is not one: give its https address, such as https://rpa.example.com");
            return 2;
        }

        ISupervisorLog log = Directory.Exists(SupervisorService.SupervisorDirectory)
            ? new FileSupervisorLog(SupervisorService.LogFile, TimeProvider.System)
            : new NoLog();
        var keyName = $"rpa-machine-{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}";
        try
        {
            EnrollAnswer answer;
            using (var key = MachineKey.Create(keyName))
            using (var handler = ControlWebSocketFactory.DefaultHandler())
            using (var http = new HttpMessageInvoker(handler))
                answer = Enrollment.EnrollAsync(http, service, token, name, key, log, CancellationToken.None).GetAwaiter().GetResult();

            WriteProtected(ConnectionFilePath, ConnectionFile.Write(new ConnectionSettings(service, answer.MachineId, keyName)));
            File.WriteAllText(SupervisorService.InstallFilePath, InstallFile.WithOutbound(File.ReadAllText(SupervisorService.InstallFilePath)));
            Console.WriteLine($"This machine is enrolled with RPA Control as {answer.Name} in pool {answer.Pool} (machine id {answer.MachineId}).");
            if (!Enrollment.IsActive(answer))
                Console.WriteLine($"Its status is {answer.Status}: it connects once an administrator of RPA Control approves it.");
            return 0;
        }
        catch (Exception e) when (e is EnrollmentException or MachineKeyException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"The enrollment did not go through: {e.Message}");
            return 1;
        }
    }

    private static int Usage()
    {
        Console.Error.WriteLine("Usage: RpaSupervisor.exe enroll --url <RPA Control's URL> [--name <machine name>], the enrollment token on standard input.");
        return 2;
    }

    /// <summary>%ProgramData%\RPA Runner\connection.json.</summary>
    internal static string ConnectionFilePath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", ConnectionFile.FileName);

    // Written whole to a file beside it that only SYSTEM and Administrators may open (owned by Administrators, nothing
    // inherited), then moved over the old one, which keeps that access list.
    private static void WriteProtected(string path, string text)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var security = new FileSecurity();
        security.SetSecurityDescriptorSddlForm("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)");
        var temporary = path + ".new";
        using (var stream = new FileInfo(temporary).Create(FileMode.Create, FileSystemRights.Write, FileShare.None, 4096, FileOptions.None, security))
        {
            var bytes = new UTF8Encoding(false).GetBytes(text);
            stream.Write(bytes, 0, bytes.Length);
        }
        File.Move(temporary, path, overwrite: true);
    }

    private sealed class NoLog : ISupervisorLog
    {
        public void Info(string message) { }

        public void Failure(SessionFailure? reason, string message) { }
    }
}
