using System.Diagnostics;
using System.Security.Principal;
using System.ServiceProcess;
using System.Security.Cryptography;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// The Windows service "RPA Supervisor" (SYSTEM). It listens on no address. It reads install.json; when mode is
/// unattended it signs the bot user in for each run RPA Control opens and out when the work is done (SessionManager),
/// and once when the installer asks for the first sign-in through its local signals (FirstSignInSignals), which it
/// answers once the runner in that session has answered (FirstSignIn.ReachRunnerAsync). When
/// connection is outbound, in any mode, the machine dials out to RPA Control; until the machine is enrolled (the
/// installer starts the service before its enrollment step) the service says so in its log and does not dial. With
/// neither it writes one line to its log and does nothing. Its log and state file are in
/// %ProgramData%\RPA Runner\supervisor\, which the installer creates and only SYSTEM and administrators can write; when
/// that folder is missing, a link or owned by anyone else, or install.json is wrong, it does not start, and says why in
/// one line (in the Windows event log for the folder, in its log otherwise). Its exit code is then 1, which the System
/// log shows as "Incorrect function". On stop it ends the connection to RPA Control and the first-sign-in signals first,
/// which also cancels a sign-in in progress, and then signs its session out, within 60 s in all.
/// </summary>
internal sealed class SupervisorService : ServiceBase
{
    public const string Name = "RPA Supervisor";

    private static readonly TimeSpan StopLimit = TimeSpan.FromSeconds(60);

    private readonly CancellationTokenSource _stop = new();
    private readonly FileSupervisorLog _log = SupervisorFiles.FileLog(SupervisorDirectory, TimeProvider.System);
    private SessionManager? _manager;
    private FirstSignInSignals? _signIn;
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
        // The kind of the exception only, never its message, which can hold what a peer or a proxy wrote.
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            _log.Failure(null, $"The RPA Supervisor failed: {e.ExceptionObject?.GetType().FullName}");
    }

    /// <summary>Where the installer keeps install.json: the install directory, which only administrators can change.</summary>
    internal static string InstallFilePath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "RPA Runner", "install.json");

    /// <summary>The service's own folder: the installer creates it for SYSTEM and administrators only.</summary>
    internal static string SupervisorDirectory =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner", "supervisor");

    private static string StateFile => Path.Combine(SupervisorDirectory, "supervisor-state.json");

    /// <summary>%ProgramData%\RPA Runner: the runner's token and certificate fingerprint, connection.json.</summary>
    private static string DataDirectory =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "RPA Runner");

    protected override void OnStart(string[] args)
    {
        // Before anything is written there. A folder the service made itself would take the rights of the folder above
        // it, which the bot user can write to.
        if (SupervisorFiles.FolderProblem(SupervisorDirectory) is { } problem)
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
        var manager = new SessionManager(sessions, new RdpHostProcess(sessions, _log, options.ScreenWidth, options.ScreenHeight), new RemoteDesktopService(), options, _log,
            TimeProvider.System);
        _manager = manager;
        var botUser = BotUserOf(install);
        // The first sign-in reaches the runner as a run does (RunnerDialer), within the time a run has for the sign-in and
        // the runner together. Made before the start completes, so that the installer, which starts the service and then
        // asks, finds them.
        var runner = new RunnerDialer(options.RunnerPort, SupervisorFiles.RunnerToken(DataDirectory, botUser, _log),
            SupervisorFiles.RunnerFingerprint(DataDirectory, botUser, _log), TimeProvider.System);
        var ready = TimeSpan.FromSeconds(options.ReadySeconds);
        _signIn = FirstSignInSignals.Serve(stop => FirstSignIn.ReachRunnerAsync(manager, runner, ready, _log, TimeProvider.System, stop), _log);
        _log.Info($"The RPA Supervisor started for {options.User}: it signs {options.User} in for the runs RPA Control opens, and listens on no address; " +
            $"the session is signed out after {options.IdleSeconds} s without a run; its desktop is {options.ScreenWidth} x {options.ScreenHeight}.");
        if (outbound) StartConnector(options, options.RunnerPort, botUser);
        else _log.Info($"{InstallFilePath} does not set {InstallFile.Connection} to \"{InstallFile.Outbound}\" yet: this machine is not enrolled with RPA Control, and the RPA Supervisor takes no runs until it is.");
    }

    // The runner's port in install.json when the supervisor does not sign the bot user in (no unattended mode), or 0.
    private static int RunnerPortOf(string install)
    {
        using var document = System.Text.Json.JsonDocument.Parse(install);
        return document.RootElement.TryGetProperty(InstallFile.RunnerPort, out var port) && port.TryGetInt32(out var value) ? value : 0;
    }

    // The bot user's account from install.json's user (name, .\name or MACHINE\name for a local user, DOMAIN\name for
    // a domain user), found when it is first needed and kept once found: a domain user is found through the domain, which
    // may not answer yet while Windows starts. Null while it names no account Windows can find.
    private static Func<SecurityIdentifier?> BotUserOf(string install)
    {
        using var document = System.Text.Json.JsonDocument.Parse(install);
        if (!document.RootElement.TryGetProperty(InstallFile.User, out var user) || user.ValueKind != System.Text.Json.JsonValueKind.String) return () => null;
        var name = user.GetString()!;
        var domain = Environment.MachineName;
        if (name.Split('\\') is [var prefix, var bare])
        {
            if (prefix != "." && !string.Equals(prefix, Environment.MachineName, StringComparison.OrdinalIgnoreCase)) domain = prefix;
            name = bare;
        }
        if (name.Length == 0 || domain.Length == 0 || name.Contains('\\') || name.Contains('@')) return () => null;
        SecurityIdentifier? found = null;
        return () =>
        {
            if (found is not null) return found;
            try
            {
                return found = new NTAccount(domain, name).Translate(typeof(SecurityIdentifier)) as SecurityIdentifier;
            }
            catch (Exception e) when (e is IdentityNotMappedException or SystemException)
            {
                return null;
            }
        };
    }

    // An outbound machine dials out to RPA Control in every mode (Rpa.Supervisor.Core.Control.ControlConnector), with
    // the settings rpa enroll wrote (connection.json, read only when SYSTEM and Administrators alone may change it,
    // SupervisorFiles.ReadConnection) and the machine key they name, by the route and certificate rule they give
    // (ControlTransport: the proxy set for this machine, else the machine's WinHTTP proxy, else directly; only the pinned
    // CA when one was given, else the Windows trust store), the machine leg and the data channels alike. Without connection.json it says so and does not
    // dial; a file or key that cannot be read or is refused is logged and read again after the connector's backoff
    // (ConnectorStart), and the rest of the service goes on meanwhile. Each data channel RPA Control opens is relayed to
    // the runner on 127.0.0.1:runnerPort (DataChannels), after the bot user is signed in when the supervisor signs it in
    // (unattended mode), to the runner whose certificate fingerprint the runner wrote (RunnerDialer); the sign-in and
    // the runner's dial get ReadySeconds together. While the connector runs, an administrator can drain the machine
    // (RpaSupervisor.exe drain, DrainSignals): it takes no new run until the drain is cancelled or the service starts again.
    private void StartConnector(SupervisorOptions? unattended, int runnerPort, Func<SecurityIdentifier?> botUser)
    {
        var path = Program.ConnectionFilePath;
        if (!File.Exists(path))
        {
            _log.Failure(null, $"{InstallFilePath} sets {InstallFile.Connection} to \"{InstallFile.Outbound}\", but this machine is not enrolled with RPA Control ({path} is missing); the RPA Supervisor does not connect to it. Run: rpa enroll -ControlUrl <RPA Control's URL>");
            return;
        }
        _connector = RunConnectorAsync(path, unattended, runnerPort, botUser);
    }

    // The connection to RPA Control as rpa status shows it (ControlStatus) goes into the state file (unattended mode:
    // SessionManager.RecordControl) at each change: started, welcomed, ended, stopped.
    private async Task RunConnectorAsync(string path, SupervisorOptions? unattended, int runnerPort, Func<SecurityIdentifier?> botUser)
    {
        var time = TimeProvider.System;
        _manager?.RecordControl(ControlStatus.Connecting(time.GetUtcNow()));
        try
        {
            var (settings, key, transport) = await ConnectorStart.ReadAsync(() =>
            {
                var read = SupervisorFiles.ReadConnection(path);
                var how = ControlTransport.From(read, new WindowsProxy(), MachineSecret.Unprotect);
                return (read, MachineKey.Open(read.KeyName), how);
            }, e =>
            {
                var problem = StartProblem(e);
                if (problem is not null) _manager?.RecordControl(ControlStatus.NotRead(problem, time.GetUtcNow()));
                return problem;
            }, _log, time, Random.Shared.NextDouble, _stop.Token);
            _machineKey = key;
            var audience = ControlSignatures.AudienceOf(settings.Url);
            _log.Info($"The RPA Supervisor connects to RPA Control at {audience}: RPA Control's certificate {transport.DescribeCertificate()}.");
            // The route of each connection, the machine leg's and the data channels', logged when it changes.
            var route = new RouteLog(_log, audience);
            var options = new ControlConnectorOptions(settings.Url, settings.MachineId, key.Sign, ProductVersion.Of(typeof(SupervisorService).Assembly));
            var channels = new DataChannels(new ControlDataChannelDialer(transport.Handler(route.Routed)),
                (IRunSession?)_manager ?? new NoRunSession(),
                new RunnerDialer(runnerPort, SupervisorFiles.RunnerToken(DataDirectory, botUser, _log), SupervisorFiles.RunnerFingerprint(DataDirectory, botUser, _log),
                    TimeProvider.System),
                _log, TimeProvider.System, TimeSpan.FromSeconds(unattended?.ReadySeconds ?? 90));
            var connector = new ControlConnector(options, new ControlWebSocketFactory(transport.Handler(route.Routed)),
                new ServiceMachineStatus(unattended is not null), channels, _log, TimeProvider.System, Random.Shared.NextDouble);
            connector.Welcomed += welcome => _manager?.RecordControl(ControlStatus.Connected(welcome, time.GetUtcNow()));
            connector.Reconnecting += retry => _manager?.RecordControl(ControlStatus.Waiting(retry, time.GetUtcNow()));
            // RpaSupervisor.exe drain reaches the data channels through these, for as long as the connector runs.
            using var drain = DrainSignals.Serve(channels, _log);
            await connector.RunAsync(_stop.Token);
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested)
        {
        }
        catch (Exception e)
        {
            _log.Failure(null, $"The connection to RPA Control stopped: {e.GetType().Name}.");
            _manager?.RecordControl(ControlStatus.Stopped(e.GetType().Name, time.GetUtcNow()));
        }
    }

    // What is wrong with connection.json, its proxy, CA or proxy credential, or the machine key, for a read that is tried
    // again; null for anything else. No message holds a credential.
    private static string? StartProblem(Exception e) => e switch
    {
        InvalidDataException or IOException or UnauthorizedAccessException or MachineKeyException => e.Message,
        System.Text.DecoderFallbackException => $"{Program.ConnectionFilePath} is not UTF-8 text",
        _ => null,
    };

    /// <summary>The machine's state for heartbeats: the mode from install.json, the policy file's hash. Whether a run is
    /// held comes from the data channels (DataChannels.Busy), which the connector adds.</summary>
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
        _signIn?.Dispose();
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
