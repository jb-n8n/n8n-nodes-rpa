using System.Security.Cryptography;
using System.ServiceProcess;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

internal static class Program
{
    /// <summary>The argument that starts the Remote Desktop host; only the service starts it.</summary>
    internal const string RdpHostMode = "rdp-host";

    /// <summary>The command that enrolls the machine with RPA Control (rpa enroll runs it).</summary>
    internal const string EnrollMode = "enroll";

    /// <summary>The installer's check, before its first step, that RPA Control answers by the route and certificate rule
    /// the RPA Supervisor will use.</summary>
    internal const string CheckMode = "check";

    /// <summary>The route and certificate rule of this machine's connection.json, for rpa status.</summary>
    internal const string RouteMode = "route";

    /// <summary>The command that changes how an enrolled machine reaches RPA Control (rpa set-route runs it).</summary>
    internal const string SetRouteMode = "set-route";

    /// <summary>The command that takes the machine out of work before it is stopped, and puts it back (drain --cancel).</summary>
    internal const string DrainMode = "drain";

    /// <summary>The installer's first sign-in of the bot user, through the service's local signals.</summary>
    internal const string SignInMode = "sign-in";

    // STA: the Remote Desktop host holds an ActiveX control.
    [STAThread]
    private static int Main(string[] args)
    {
        switch (args)
        {
            case [RdpHostMode, var width, var height]
                when int.TryParse(width, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var w)
                && int.TryParse(height, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var h):
                return RdpHostWindow.Run(w, h);
            case [EnrollMode, .. var rest]:
                return Enroll(rest);
            case [CheckMode, .. var rest]:
                return Check(rest);
            case [RouteMode]:
                return Route();
            case [SetRouteMode, .. var rest]:
                return SetRoute(rest);
            case [DrainMode, .. var rest]:
                return Drain(rest);
            case [SignInMode, .. var rest]:
                return SignIn(rest);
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
    /// enroll --url &lt;RPA Control's URL&gt; [--name &lt;machine name&gt;] [--proxy [--proxy-credential]]
    /// [--ca &lt;CA certificate file&gt;], and on standard input (RouteInput: never an argument, which process auditing
    /// records) the enrollment token, then with --proxy the proxy's address or PAC URL, then with --proxy-credential its
    /// user name and password, one line each. Makes a
    /// new machine key (MachineKey.Create, a new key name each time, so an earlier key is never replaced; a key no
    /// enrollment took is removed again, or said to stay when the key store refuses), enrolls it
    /// (Enrollment) by the route the proxy gives (ProxySettings: else the machine's WinHTTP proxy, else directly) and,
    /// with --ca, accepting only a certificate that chains to that CA; writes connection.json (SYSTEM and Administrators
    /// only) with the proxy, its credentials protected with DPAPI in machine scope, and the CA; and sets install.json's
    /// connection to outbound. RPA Control's URL must be https or wss (Enrollment.ServiceUrl), and its answer must come
    /// within Enrollment.AnswerLimit. When RPA Control accepted but connection.json could not be written, it says that
    /// the name is now held in RPA Control and must be released before enrolling again. Exit 0 when enrolled, 1 when it
    /// did not go through or connection.json was not written, 2 for wrong arguments.
    /// </summary>
    private static int Enroll(string[] args)
    {
        if (ParseArguments(args, withName: true, withUrl: true) is not { } given) return Usage();
        if (!Console.IsInputRedirected)
        {
            Console.Error.WriteLine("Give the enrollment token on standard input: rpa enroll asks for it.");
            return 2;
        }
        // The first line as UTF-8, without a byte order mark and white space around it (EnrollmentInput): not through
        // Console.In, which reads in the console's code page and keeps a byte order mark as a character.
        var lines = EnrollmentInput.ReadLines(Console.OpenStandardInput(), 1 + RouteLines(given));
        var token = lines[0];
        var name = given.Name ?? Environment.MachineName;
        if (!ControlFormats.Matches("name", name))
        {
            Console.Error.WriteLine("A machine name is 1 to 63 of A-Z a-z 0-9 . _ - and starts with a letter or a digit: give one with -Name.");
            return 2;
        }
        Uri service;
        ControlTransport transport;
        try
        {
            service = Enrollment.ServiceUrl(given.Url!);
            transport = Transport(given, lines.Skip(1).ToList());
        }
        catch (Exception e) when (e is EnrollmentException or ControlRouteException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine(e.Message);
            return 2;
        }

        // The service's log only in the service's own folder as the installer makes it (SupervisorFiles.FolderProblem);
        // otherwise this enrollment logs nowhere but here.
        var log = SupervisorFiles.Log(SupervisorService.SupervisorDirectory, TimeProvider.System);
        var keyName = $"rpa-machine-{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}";
        try
        {
            EnrollAnswer answer;
            EnrollAnswer? accepted = null;
            var route = new RouteLog(new ConsoleAndLog(log), ControlSignatures.AudienceOf(service));
            using var key = MachineKey.Create(keyName);
            // Once the key is made: the installer removes the key this line names when its first install fails.
            Console.WriteLine($"Made the machine key {keyName} in the Windows key store.");
            try
            {
                using (var handler = transport.Handler(route.Routed))
                using (var http = new HttpMessageInvoker(handler))
                    answer = Enrollment.EnrollAsync(http, service, token, name, key, log, CancellationToken.None).GetAwaiter().GetResult();
                accepted = answer;

                var credential = transport.Proxy.Credential is { } c ? MachineSecret.Protect(c.ToBytes()) : null;
                ProtectedFile.Write(ConnectionFilePath, ConnectionFile.Write(new ConnectionSettings(service, answer.MachineId, keyName,
                    transport.Ca?.Pem, transport.Proxy.Install?.Stored, credential)));
            }
            catch (Exception e) when (e is EnrollmentException or MachineKeyException or InvalidDataException or IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                // No connection.json names the key: it is removed again, when the key store lets this account.
                if (accepted is null)
                {
                    Remove(key, "no enrollment uses it");
                    throw;
                }
                // RPA Control took the enrollment, so its name is held there; without connection.json this machine
                // cannot use it, and enrolling again under that name is refused until the name is released.
                Console.Error.WriteLine($"RPA Control accepted this machine as {accepted.Name} (machine id {accepted.MachineId}), but connection.json could not be written: {e.Message}");
                Console.Error.WriteLine($"The name {accepted.Name} is now held in RPA Control: release it on RPA Control's side (control release {accepted.Name}) before you enroll this machine again.");
                Remove(key, "without connection.json this machine cannot use it");
                return 1;
            }
            File.WriteAllText(SupervisorService.InstallFilePath, InstallFile.WithOutbound(File.ReadAllText(SupervisorService.InstallFilePath)));
            Console.WriteLine($"This machine is enrolled with RPA Control as {answer.Name} in pool {answer.Pool} (machine id {answer.MachineId}).");
            Console.WriteLine($"RPA Control's certificate {transport.DescribeCertificate()}.");
            if (!Enrollment.IsActive(answer))
                Console.WriteLine($"Its status is {answer.Status}: it connects once an administrator of RPA Control approves it.");
            return 0;
        }
        catch (Exception e) when (e is EnrollmentException or MachineKeyException or InvalidDataException or IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            Console.Error.WriteLine($"The enrollment did not go through: {e.Message}");
            return 1;
        }
    }

    // Removes a key no connection.json names, and says whether it is gone and why (unused: why no one uses it); a key
    // the store keeps stays, unused.
    private static void Remove(CreatedMachineKey key, string unused)
    {
        try
        {
            key.Remove();
            Console.WriteLine($"Removed the machine key {key.Name} from the Windows key store again: {unused}.");
        }
        catch (MachineKeyException e)
        {
            Console.WriteLine($"{e.Message} It stays there, unused: {unused}.");
        }
    }

    /// <summary>
    /// set-route [--proxy [--proxy-credential]] [--ca &lt;CA certificate file&gt;], and on standard input the lines of
    /// enroll's input after its token (RouteInput: the proxy, then its user name and password): replaces the route of
    /// this enrolled machine to RPA Control (RouteChange) whole, without an enrollment: RPA Control at the enrolled URL
    /// must answer /healthz by the new route first (ControlReach: its refusal of a call without a credential); then
    /// connection.json is written once with the same URL, machine id and key, and the new proxy, credentials (DPAPI,
    /// machine scope) and CA. The proxy is the one given (none without --proxy); a machine that pins a CA must be given --ca (RouteChange.PinRefusal, exit 2 before anything is read or
    /// checked), so set-route never stops pinning. Says what changed. Exit 0 when connection.json was
    /// written (rpa set-route then restarts the RPA Supervisor), 1 when nothing was changed (not enrolled, or RPA Control
    /// did not answer by the new route, or the file could not be written), 2 for wrong arguments or settings.
    /// </summary>
    private static int SetRoute(string[] args)
    {
        if (ParseArguments(args, withName: false, withUrl: false) is not { } given) return Usage();
        ConnectionSettings current;
        try
        {
            current = SupervisorFiles.ReadConnection(ConnectionFilePath);
        }
        catch (FileNotFoundException)
        {
            Console.Error.WriteLine("This machine is not enrolled with RPA Control (it has no connection.json): enroll it with rpa enroll, which takes the same -Proxy, -ProxyCredentialFile, -ProxyCredential and -ControlCa. Nothing was changed.");
            return 1;
        }
        catch (Exception e) when (e is InvalidDataException or IOException or UnauthorizedAccessException or System.Text.DecoderFallbackException)
        {
            Console.Error.WriteLine($"{e.Message} Nothing was changed.");
            return 1;
        }
        // A pinned CA is never left out: refused before the input (the proxy's credentials) is read or anything checked.
        if (RouteChange.PinRefusal(current, given.Ca is not null) is { } pinned)
        {
            Console.Error.WriteLine(pinned);
            return 2;
        }
        ControlTransport transport;
        try
        {
            if (given.Proxy && !Console.IsInputRedirected) throw new IOException("Give the proxy, and its user name and password, on standard input.");
            IReadOnlyList<string> lines = given.Proxy ? EnrollmentInput.ReadLines(Console.OpenStandardInput(), RouteLines(given)) : Array.Empty<string>();
            transport = Transport(given, lines);
        }
        catch (Exception e) when (e is ControlRouteException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"{e.Message} Nothing was changed.");
            return 2;
        }

        var log = SupervisorFiles.Log(SupervisorService.SupervisorDirectory, TimeProvider.System);
        var route = new RouteLog(new ConsoleAndLog(null), ControlSignatures.AudienceOf(current.Url));
        RouteChangeResult result;
        try
        {
            result = RouteChange.ApplyAsync(current, transport,
                async (t, ct) => (await ControlReach.CheckAsync(t, current.Url, route.Routed, ct))?.ToString(),
                MachineSecret.Protect, text => ProtectedFile.Write(ConnectionFilePath, text), CancellationToken.None).GetAwaiter().GetResult();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            Console.Error.WriteLine($"The new route was not written: {e.Message}");
            return 1;
        }
        foreach (var line in result.Lines)
        {
            if (result.Changed) log.Info($"rpa set-route: {line}");
            (result.Changed ? Console.Out : Console.Error).WriteLine(line);
        }
        if (result.Changed) Console.WriteLine($"RPA Control's certificate {transport.DescribeCertificate()}.");
        return result.Changed ? 0 : 1;
    }

    /// <summary>
    /// check --url &lt;RPA Control's URL&gt; [--proxy [--proxy-credential]] [--ca &lt;file&gt;], and on standard input the
    /// lines of enroll's input after its token (RouteInput: the proxy, then its user name and password): GET /healthz
    /// without a credential (ControlReach: RPA Control answers with its refusal) by the route and with the certificate
    /// rule rpa enroll would give the RPA Supervisor, so the installer refuses before its first step exactly when the
    /// supervisor could not connect. It sends nothing else and writes nothing. Prints the route on standard output; exit 0 when RPA Control answered, 1 when not, with the
    /// reason on the first line of standard error and, on the next, what to do for that failure and the route taken
    /// (none when the reason says it); 2 for wrong arguments or settings (the reason on standard error).
    /// </summary>
    private static int Check(string[] args)
    {
        if (ParseArguments(args, withName: false, withUrl: true) is not { } given) return Usage();
        Uri service;
        ControlTransport transport;
        try
        {
            if (given.Proxy && !Console.IsInputRedirected) throw new IOException("Give the proxy, and its user name and password, on standard input.");
            IReadOnlyList<string> lines = given.Proxy ? EnrollmentInput.ReadLines(Console.OpenStandardInput(), RouteLines(given)) : Array.Empty<string>();
            service = Enrollment.ServiceUrl(given.Url!);
            transport = Transport(given, lines);
        }
        catch (Exception e) when (e is EnrollmentException or ControlRouteException or InvalidDataException or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine(e.Message);
            return 2;
        }
        var route = new RouteLog(new ConsoleAndLog(null), ControlSignatures.AudienceOf(service));
        var problem = ControlReach.CheckAsync(transport, service, route.Routed, CancellationToken.None).GetAwaiter().GetResult();
        Console.WriteLine($"RPA Control's certificate {transport.DescribeCertificate()}.");
        if (problem is null) return 0;
        Console.Error.WriteLine(problem.Reason);
        if (problem.Advice is { } advice) Console.Error.WriteLine(advice);
        return 1;
    }

    /// <summary>route: the route this machine's connection.json gives the connection to RPA Control now, and its
    /// certificate rule, in two lines without a credential (rpa status). Exit 0, or 1 with the reason on standard error
    /// when connection.json cannot be read or the route cannot be found.</summary>
    private static int Route()
    {
        try
        {
            var settings = SupervisorFiles.ReadConnection(ConnectionFilePath);
            var transport = ControlTransport.From(settings, new WindowsProxy(), MachineSecret.Unprotect);
            Console.WriteLine($"The connection to RPA Control goes {transport.Proxy.RouteFor(settings.Url).Describe()}.");
            Console.WriteLine($"RPA Control's certificate {transport.DescribeCertificate()}.");
            return 0;
        }
        catch (Exception e) when (e is ControlRouteException or InvalidDataException or IOException or UnauthorizedAccessException or System.Text.DecoderFallbackException)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    /// <summary>
    /// drain [--timeout &lt;seconds&gt;], drain --cancel: asks the running service to take no new run and waits until no
    /// run is in progress, or ends a drain (DrainCommand, through the service's DrainSignals, which only an administrator
    /// or SYSTEM may open). Exit 0 when drained (or cancelled), 1 when this account may not reach the service or its
    /// signals are not the service's, 2 for wrong arguments, 3 when the drain did not finish and is cancelled (the machine
    /// takes runs again), 4 when the service is not installed, not running, takes no runs from RPA Control, stopped
    /// meanwhile or did not answer.
    /// </summary>
    private static int Drain(string[] args)
    {
        if (DrainCommand.Parse(args) is not { } given) return Usage();
        using var service = new ServiceController(SupervisorService.Name);
        ServiceControllerStatus status;
        try
        {
            status = service.Status;
        }
        catch (InvalidOperationException)
        {
            Console.Error.WriteLine($"The {SupervisorService.Name} service is not installed on this machine.");
            return DrainCommand.NoService;
        }
        if (status != ServiceControllerStatus.Running)
        {
            Console.Error.WriteLine($"The {SupervisorService.Name} service is not running ({status}): it takes no runs.");
            return DrainCommand.NoService;
        }
        DrainSignals signals;
        try
        {
            signals = DrainSignals.Open();
        }
        catch (WaitHandleCannotBeOpenedException)
        {
            Console.Error.WriteLine("The RPA Supervisor takes no runs from RPA Control now (this machine is not enrolled, or the service has not read its connection settings): there is nothing to drain.");
            return DrainCommand.NoService;
        }
        catch (UnauthorizedAccessException)
        {
            Console.Error.WriteLine("Only an administrator can drain this machine: run this in an administrator window.");
            return DrainCommand.Refused;
        }
        catch (Exception e) when (e is InvalidDataException or IOException)
        {
            Console.Error.WriteLine($"{e.Message.TrimEnd('.')}. Nothing was changed.");
            return DrainCommand.Refused;
        }
        using (signals)
        {
            if (given.Cancel) return DrainCommand.Cancel(signals.Events, Console.Out, Console.Error);
            using var interrupt = new CancellationTokenSource();
            ConsoleCancelEventHandler stop = (_, e) =>
            {
                // Ctrl+C ends the wait, and the drain with it.
                e.Cancel = true;
                interrupt.Cancel();
            };
            Console.CancelKeyPress += stop;
            try
            {
                return DrainCommand.Drain(signals.Events, () => IsRunning(service), given.Timeout, interrupt.Token, Console.Out, Console.Error);
            }
            finally
            {
                Console.CancelKeyPress -= stop;
            }
        }
    }

    /// <summary>
    /// sign-in: the installer's first sign-in of the bot user (FirstSignIn), through the service's local signals
    /// (FirstSignInSignals), never a connection. Asks the running service once and waits up to FirstSignIn.Limit for its
    /// answer. A service that is starting gets a few seconds to make its signals. Exit 0 when the bot user was signed in
    /// and the runner in its session answered, 1 when the sign-in failed or the runner did not answer (the service's log
    /// says why), 3 when no answer came in time, 4 when the
    /// service does not run in unattended mode, or this account may not open its signals, or they are not the service's,
    /// and 2 for wrong arguments. Only an administrator in an elevated window, or SYSTEM, can open them.
    /// </summary>
    private static int SignIn(string[] args)
    {
        if (args.Length != 0) return Usage();
        var until = DateTime.UtcNow + TimeSpan.FromSeconds(15);
        FirstSignInSignals signals;
        while (true)
        {
            try
            {
                signals = FirstSignInSignals.Open();
                break;
            }
            catch (WaitHandleCannotBeOpenedException) when (DateTime.UtcNow < until)
            {
                Thread.Sleep(500);
            }
            catch (WaitHandleCannotBeOpenedException)
            {
                Console.Error.WriteLine($"The {SupervisorService.Name} service does not answer a sign-in: it does not run, it does not run in unattended mode, or it could not make its signals (its log says why).");
                return FirstSignIn.NoService;
            }
            catch (UnauthorizedAccessException)
            {
                Console.Error.WriteLine("Only an administrator can ask for the first sign-in: run this in an administrator window.");
                return FirstSignIn.NoService;
            }
            catch (Exception e) when (e is InvalidDataException or IOException)
            {
                Console.Error.WriteLine($"{e.Message.TrimEnd('.')}.");
                return FirstSignIn.NoService;
            }
        }
        using (signals)
        {
            var answer = FirstSignIn.Ask(signals.Events, FirstSignIn.Limit);
            if (answer == FirstSignIn.SignedIn) Console.WriteLine("The RPA Supervisor signed the bot user in, and the runner in its session answered.");
            else if (answer == FirstSignIn.Failed) Console.Error.WriteLine("The RPA Supervisor could not sign the bot user in, or the runner in its session did not answer: its log (supervisor.log) says why.");
            else Console.Error.WriteLine($"The RPA Supervisor did not answer within {FirstSignIn.Limit.TotalSeconds:0} s.");
            return answer;
        }
    }

    // Whether the service runs now.
    private static bool IsRunning(ServiceController service)
    {
        try
        {
            service.Refresh();
            return service.Status == ServiceControllerStatus.Running;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private sealed record Arguments(string? Url, string? Name, bool Proxy, bool ProxyCredential, string? Ca);

    // RouteInput, the one input format of enroll and check: after enroll's token, with --proxy the proxy's address or PAC
    // URL, then with --proxy-credential its user name and password, one line each. The proxy is never an argument: a PAC
    // URL's query can hold a key, and Windows process auditing (event 4688), Sysmon and EDR agents record command lines.
    private static int RouteLines(Arguments given) => (given.Proxy ? 1 : 0) + (given.ProxyCredential ? 2 : 0);

    // --url (required with withUrl, refused without), --name (with withName), --proxy, --proxy-credential (with --proxy),
    // --ca; each once.
    private static Arguments? ParseArguments(string[] args, bool withName, bool withUrl)
    {
        string? url = null, name = null, ca = null;
        bool proxy = false, credential = false;
        for (var i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--url" when withUrl && i + 1 < args.Length && url is null:
                    url = args[++i];
                    break;
                case "--name" when withName && i + 1 < args.Length && name is null:
                    name = args[++i];
                    break;
                case "--proxy" when !proxy:
                    proxy = true;
                    break;
                case "--proxy-credential" when !credential:
                    credential = true;
                    break;
                case "--ca" when i + 1 < args.Length && ca is null:
                    ca = args[++i];
                    break;
                default:
                    return null;
            }
        }
        if ((withUrl && url is null) || (credential && !proxy)) return null;
        return new Arguments(url, name, proxy, credential, ca);
    }

    // The proxy settings and the CA of the arguments; routeLines are the input's lines after enroll's token (RouteInput).
    // The CA file is read here (an administrator runs this) and checked: a root CA, valid now.
    private static ControlTransport Transport(Arguments given, IReadOnlyList<string> routeLines)
    {
        var proxy = given.Proxy ? InstallProxy.Parse(routeLines[0]) : null;
        var credential = given.ProxyCredential ? ProxyCredential.Of(routeLines[1], routeLines[2]) : null;
        PinnedCa? ca = null;
        if (given.Ca is not null)
        {
            byte[] bytes;
            try
            {
                bytes = File.ReadAllBytes(given.Ca);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                throw new IOException($"The CA certificate file {given.Ca} could not be read: {e.Message}");
            }
            ca = PinnedCa.FromBytes(bytes, DateTimeOffset.UtcNow);
        }
        return new ControlTransport(new ProxySettings(proxy, credential, new WindowsProxy()), ca);
    }

    private static int Usage()
    {
        Console.Error.WriteLine("Usage: RpaSupervisor.exe enroll --url <RPA Control's URL> [--name <machine name>] [--proxy [--proxy-credential]] [--ca <CA certificate file>], and on standard input the enrollment token, then with --proxy the proxy's address or PAC URL, then with --proxy-credential its user name and password, one line each.");
        Console.Error.WriteLine("       RpaSupervisor.exe check --url <RPA Control's URL> [--proxy [--proxy-credential]] [--ca <CA certificate file>], and the same lines on standard input without the token.");
        Console.Error.WriteLine("       RpaSupervisor.exe route");
        Console.Error.WriteLine("       RpaSupervisor.exe set-route [--proxy [--proxy-credential]] [--ca <CA certificate file>], and the same lines on standard input as check.");
        Console.Error.WriteLine("       RpaSupervisor.exe drain [--timeout <seconds>]");
        Console.Error.WriteLine("       RpaSupervisor.exe drain --cancel");
        Console.Error.WriteLine("       RpaSupervisor.exe sign-in");
        return 2;
    }

    // A log line for the route goes to the service's log (when there is one) and to standard output.
    private sealed class ConsoleAndLog(ISupervisorLog? log) : ISupervisorLog
    {
        public void Info(string message)
        {
            log?.Info(message);
            Console.WriteLine(message);
        }

        public void Failure(SessionFailure? reason, string message)
        {
            log?.Failure(reason, message);
            Console.Error.WriteLine(message);
        }
    }

    /// <summary>%ProgramData%\RPA Runner\connection.json.</summary>
    internal static string ConnectionFilePath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", ConnectionFile.FileName);
}
