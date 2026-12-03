using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Security.Cryptography;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// The Windows service "RPA Supervisor" (SYSTEM). It reads install.json; when mode is unattended it runs the port proxy
/// in front of the runner and the browser host, which signs the bot user in when n8n connects and out when the work is
/// done (SessionManager). When connection is outbound, in any mode, the machine is meant to dial out to RPA Control;
/// until the machine is enrolled the service says so in its log and does not dial. With neither it writes one line to
/// its log and does nothing. Its log and state file are in %ProgramData%\RPA Runner\supervisor\, which the installer
/// creates and only SYSTEM and administrators can write; when that folder is missing, a link or owned by anyone else,
/// or install.json is wrong, or a port cannot be listened on, it does not start, and says why in one line (in the
/// Windows event log for the folder, in its log otherwise). Its exit code is then 1, which the System log shows as
/// "Incorrect function". On stop it ends the proxy's run first, which also cancels a sign-in in progress, and then signs
/// its session out, within 60 s in all.
/// </summary>
internal sealed class SupervisorService : ServiceBase
{
    public const string Name = "RPA Supervisor";

    private static readonly TimeSpan StopLimit = TimeSpan.FromSeconds(60);

    private readonly CancellationTokenSource _stop = new();
    private readonly FileSupervisorLog _log = new(LogFile, TimeProvider.System);
    private SessionManager? _manager;
    private Task? _proxy;
    private Task? _connector;
    private IMachineKey? _machineKey;
    private int _stopped;

    public SupervisorService()
    {
        ServiceName = Name;
        CanStop = true;
        CanShutdown = true;
        CanPauseAndContinue = false;
        // Start failures are written once, by the service itself, without a stack trace.
        AutoLog = false;
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            _log.Failure(null, $"The RPA Supervisor failed: {(e.ExceptionObject as Exception)?.Message}");
    }

    /// <summary>Where the installer keeps install.json: the install directory, which only administrators can change.</summary>
    internal static string InstallFilePath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "RPA Runner", "install.json");

    /// <summary>The service's own folder: the installer creates it for SYSTEM and administrators only.</summary>
    internal static string SupervisorDirectory =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "supervisor");

    private static string StateFile => Path.Combine(SupervisorDirectory, "supervisor-state.json");

    internal static string LogFile => Path.Combine(SupervisorDirectory, "supervisor.log");

    protected override void OnStart(string[] args)
    {
        // Before anything is written there. A folder the service made itself would take the rights of the folder above
        // it, which the bot user can write to.
        if (FolderProblem() is { } problem)
            throw Refuse($"The RPA Supervisor did not start: its folder {SupervisorDirectory} {problem}", inEventLog: true);

        SupervisorOptions? options;
        bool outbound;
        string install;
        try
        {
            install = File.ReadAllText(InstallFilePath);
            outbound = InstallFile.IsOutbound(install);
            options = InstallFile.ToOptions(install, StateFile, Environment.MachineName);
        }
        catch (InvalidDataException e)
        {
            throw Refuse($"The RPA Supervisor did not start: {e.Message}");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw Refuse($"The RPA Supervisor did not start: {InstallFilePath} could not be read: {e.Message}");
        }
        if (options is null)
        {
            if (outbound)
                StartConnector(null, RunnerPortOf(install), BotUserOf(install));
            else
                _log.Info($"{InstallFilePath} sets neither {InstallFile.Mode} to \"{InstallFile.Unattended}\" nor {InstallFile.Connection} to \"{InstallFile.Outbound}\"; the RPA Supervisor does nothing.");
            return;
        }

        var sessions = new WindowsSessions();
        _manager = new SessionManager(sessions, new RdpHostProcess(sessions, _log), new RemoteDesktopService(), options, _log,
            TimeProvider.System);
        // RunAsync binds every listener before its first wait, so a port it cannot listen on fails the start.
        var proxy = new PortProxy(_manager, options, _log).RunAsync(_stop.Token);
        if (proxy.IsFaulted) throw Refuse($"The RPA Supervisor did not start: it cannot listen: {proxy.Exception!.GetBaseException().Message}");
        _proxy = proxy;
        _ = WatchAsync(proxy);

        var ports = string.Join(", ", options.Ports.Select(p => $"{p.ListenPort} to 127.0.0.1:{p.TargetPort}"));
        _log.Info($"The RPA Supervisor started for {options.User}: it listens on {string.Join(", ", options.ListenAddresses)} " +
            $"and passes port {ports}; the session is signed out after {options.IdleSeconds} s without a connection.");
        if (outbound) StartConnector(options, options.Ports[0].TargetPort, BotUserOf(install));
    }

    // The runner's port in install.json when the supervisor does not proxy it (no unattended mode), or 0.
    private static int RunnerPortOf(string install)
    {
        using var document = System.Text.Json.JsonDocument.Parse(install);
        return document.RootElement.TryGetProperty(InstallFile.RunnerPort, out var port) && port.TryGetInt32(out var value) ? value : 0;
    }

    private static string RunnerDataPath(string name) =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", name);

    // The bot user's account from install.json's user (name, .\name or MACHINE\name), or null when it names no local
    // account of this machine.
    private static SecurityIdentifier? BotUserOf(string install)
    {
        using var document = System.Text.Json.JsonDocument.Parse(install);
        if (!document.RootElement.TryGetProperty(InstallFile.User, out var user) || user.ValueKind != System.Text.Json.JsonValueKind.String) return null;
        var name = user.GetString()!;
        if (name.Split('\\') is [var prefix, var bare] && (prefix == "." || string.Equals(prefix, Environment.MachineName, StringComparison.OrdinalIgnoreCase)))
            name = bare;
        if (name.Length == 0 || name.Contains('\\') || name.Contains('@')) return null;
        try
        {
            return new NTAccount(Environment.MachineName, name).Translate(typeof(SecurityIdentifier)) as SecurityIdentifier;
        }
        catch (Exception e) when (e is IdentityNotMappedException or SystemException)
        {
            return null;
        }
    }

    // The fingerprint the runner wrote at its start, read only when protected as the runner writes it (ProtectedFile);
    // null otherwise, and then the dialer sends nothing.
    private Func<string?> RunnerFingerprint(SecurityIdentifier? botUser) =>
        RunnerFile("runner-certificate.sha256", "the runner's certificate fingerprint", botUser, ProtectedFile.ReadForBotUser);

    // The runner's token, read only when protected as the installer writes it (owned by SYSTEM or Administrators, only
    // they and the bot user in its access list, not a link: ProtectedFile), never by following the name to another
    // file; null otherwise, and then the dialer makes no attempt. Its form is checked by the dialer
    // (RunnerDialer.IsRunnerToken) before it goes into a header.
    private Func<string?> RunnerToken(SecurityIdentifier? botUser) =>
        RunnerFile("token", "the runner's token", botUser, ProtectedFile.ReadInstalledForBotUser);

    // A file of the runner's data folder read with read (a ProtectedFile read for the bot user), or null when it is
    // missing (the runner has not started yet) or refused. What is wrong is logged once each time it changes, never the
    // file's text.
    private Func<string?> RunnerFile(string name, string what, SecurityIdentifier? botUser, Func<string, SecurityIdentifier, string> read)
    {
        var path = RunnerDataPath(name);
        string? logged = null;
        return () =>
        {
            string? problem;
            try
            {
                if (botUser is not null) return read(path, botUser);
                problem = $"install.json's {InstallFile.User} names no account of this machine, so {what} is not trusted";
            }
            catch (FileNotFoundException)
            {
                return null;
            }
            catch (Exception e) when (e is InvalidDataException or IOException or UnauthorizedAccessException)
            {
                problem = e.Message;
            }
            catch (System.Text.DecoderFallbackException)
            {
                problem = $"{path} is not UTF-8 text";
            }
            if (problem != Interlocked.Exchange(ref logged, problem))
                _log.Failure(null, $"The RPA Supervisor does not connect to the runner: {problem}");
            return null;
        };
    }

    // An outbound machine dials out to RPA Control in every mode (Rpa.Supervisor.Core.Control.ControlConnector), with
    // the settings rpa enroll wrote (connection.json, read only when SYSTEM and Administrators alone may change it,
    // ProtectedFile) and the machine key they name. Without them, or with a file or key that is refused, it says so and
    // does not dial; the rest of the service goes on. Each data channel RPA Control opens is relayed to the runner on
    // 127.0.0.1:runnerPort (DataChannels), after the bot user is signed in when the supervisor signs it in (unattended
    // mode), to the runner whose certificate fingerprint the runner wrote (RunnerDialer).
    private void StartConnector(SupervisorOptions? unattended, int runnerPort, SecurityIdentifier? botUser)
    {
        var path = Program.ConnectionFilePath;
        if (!File.Exists(path))
        {
            _log.Failure(null, $"{InstallFilePath} sets {InstallFile.Connection} to \"{InstallFile.Outbound}\", but this machine is not enrolled with RPA Control ({path} is missing); the RPA Supervisor does not connect to it. Run: rpa enroll -ControlUrl <RPA Control's URL>");
            return;
        }
        ConnectionSettings settings;
        IMachineKey key;
        try
        {
            settings = ConnectionFile.Read(ProtectedFile.Read(path));
            key = MachineKey.Open(settings.KeyName);
        }
        catch (Exception e) when (e is InvalidDataException or IOException or UnauthorizedAccessException or MachineKeyException)
        {
            _log.Failure(null, $"The RPA Supervisor does not connect to RPA Control: {e.Message}");
            return;
        }
        var version = typeof(SupervisorService).Assembly.GetName().Version ?? new Version(0, 0, 0);
        var options = new ControlConnectorOptions(settings.Url, settings.MachineId, key.Sign, $"{version.Major}.{version.Minor}.{Math.Max(version.Build, 0)}");
        var channels = new DataChannels(new ControlDataChannelDialer(ControlWebSocketFactory.DefaultHandler()),
            (IRunSession?)_manager ?? new NoRunSession(),
            new RunnerDialer(runnerPort, RunnerToken(botUser), RunnerFingerprint(botUser), TimeProvider.System, TimeSpan.FromSeconds(unattended?.ReadySeconds ?? 90)), _log);
        var connector = new ControlConnector(options, new ControlWebSocketFactory(ControlWebSocketFactory.DefaultHandler()),
            new ServiceMachineStatus(unattended is not null), channels, _log, TimeProvider.System, Random.Shared.NextDouble);
        _machineKey = key;
        _connector = RunConnectorAsync(connector);
    }

    private async Task RunConnectorAsync(ControlConnector connector)
    {
        try
        {
            await connector.RunAsync(_stop.Token);
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested)
        {
        }
        catch (Exception e)
        {
            _log.Failure(null, $"The connection to RPA Control stopped: {e.GetType().Name}.");
        }
    }

    /// <summary>The machine's state for heartbeats: the mode from install.json, the policy file's hash. The bot user's
    /// session and whether a run is held come with the data channels.</summary>
    private sealed class ServiceMachineStatus(bool unattended) : IMachineStatus
    {
        private static readonly string PolicyFile =
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "policy.json");

        public MachineStatus Read()
        {
            byte[] policy;
            try
            {
                policy = File.ReadAllBytes(PolicyFile);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                policy = [];
            }
            return new MachineStatus(unattended ? HeartbeatModes.Unattended : HeartbeatModes.SignedIn, HeartbeatSessions.Other, false,
                Convert.ToHexString(SHA256.HashData(policy)).ToLowerInvariant());
        }
    }

    // The folder must be there, be a folder and not a link (a reparse point), and be owned by SYSTEM or Administrators,
    // as the installer creates it. Its access rules are not read.
    private static string? FolderProblem()
    {
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(SupervisorDirectory);
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException)
        {
            return "is missing. Run the installer again to create it.";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return $"could not be checked: {e.Message}";
        }
        const string Again = "Remove it and run the installer again to create it.";
        if (!attributes.HasFlag(FileAttributes.Directory)) return $"is not a folder. {Again}";
        if (attributes.HasFlag(FileAttributes.ReparsePoint)) return $"is a link (a reparse point), not a folder. {Again}";
        IdentityReference? owner;
        try
        {
            owner = new DirectoryInfo(SupervisorDirectory).GetAccessControl(AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return $"could not be checked: {e.Message}";
        }
        if (owner is SecurityIdentifier sid
            && (sid.IsWellKnown(WellKnownSidType.LocalSystemSid) || sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)))
            return null;
        return $"is owned by {AccountName(owner)}, not by SYSTEM or Administrators. {Again}";
    }

    private static string AccountName(IdentityReference? owner)
    {
        if (owner is null) return "nobody";
        try
        {
            return owner.Translate(typeof(NTAccount)).Value;
        }
        catch (IdentityNotMappedException)
        {
            return owner.Value;
        }
    }

    protected override void OnStop() => Shutdown();

    protected override void OnShutdown() => Shutdown();

    private void Shutdown()
    {
        if (Interlocked.Exchange(ref _stopped, 1) == 1) return;
        if (_manager is null)
        {
            // Only the connector (or nothing) runs: it closes the machine leg on the stop.
            _stop.Cancel();
            _connector?.Wait(StopLimit);
            _machineKey?.Dispose();
            if (_connector is not null) _log.Info("The RPA Supervisor stopped.");
            return;
        }
        var stopping = Stopwatch.StartNew();
        TimeSpan Left() => StopLimit - stopping.Elapsed is var left && left > TimeSpan.Zero ? left : TimeSpan.Zero;
        try
        {
            RequestAdditionalTime((int)StopLimit.TotalMilliseconds);
        }
        catch (InvalidOperationException)
        {
            // Not in a state that takes more time (the machine is shutting down); go on within what Windows gives.
        }
        _stop.Cancel();
        _connector?.Wait(Left());
        _machineKey?.Dispose();
        try
        {
            _proxy?.Wait(Left());
        }
        catch (AggregateException)
        {
            // Logged by WatchAsync.
        }
        try
        {
            if (!_manager.StopAsync().Wait(Left()))
                _log.Failure(null, $"Signing the session out did not finish within {StopLimit.TotalSeconds:0} s of the stop.");
        }
        catch (AggregateException e)
        {
            _log.Failure(null, $"Signing the session out on stop failed: {e.GetBaseException().Message}");
        }
        _log.Info("The RPA Supervisor stopped.");
    }

    // The proxy serves until the stop; if it ends before, the service stops with an error.
    private async Task WatchAsync(Task proxy)
    {
        try
        {
            await proxy;
        }
        catch (Exception e) when (!_stop.IsCancellationRequested)
        {
            _log.Failure(null, $"The RPA Supervisor's listener failed: {e.Message}");
            ExitCode = 1;
            Stop();
        }
    }

    // A start that does not go ahead: one line in the service's log, or in the Windows event log when there is no log
    // folder. Program.Main ends the process quietly after it.
    private StartRefused Refuse(string message, bool inEventLog = false)
    {
        if (inEventLog)
        {
            try
            {
                EventLog.WriteEntry(message, EventLogEntryType.Error);
            }
            catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or System.Security.SecurityException)
            {
                // Nowhere left to say it; the service's state and exit code still show the failed start.
            }
        }
        else
        {
            _log.Failure(null, message);
        }
        ExitCode = 1;
        return new StartRefused(message);
    }
}

/// <summary>A start of the service that did not go ahead; its reason is logged already.</summary>
internal sealed class StartRefused(string message) : Exception(message);
