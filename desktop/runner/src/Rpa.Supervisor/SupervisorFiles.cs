using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using Rpa.Supervisor.Core;
using Rpa.Supervisor.Core.Control;

namespace Rpa.Supervisor;

/// <summary>
/// The files the RPA Supervisor writes and reads, and the checks it makes first: its own folder (its log), which it
/// writes in only when the folder is as the installer creates it; connection.json, read only when SYSTEM and
/// Administrators alone may change it; the runner's token and certificate fingerprint, read only when protected as the
/// installer and the runner write them (ProtectedFile). No file is followed through a link.
/// </summary>
[SupportedOSPlatform("windows")]
internal static class SupervisorFiles
{
    internal const string LogFileName = "supervisor.log";
    internal const string TokenFileName = "token";
    internal const string FingerprintFileName = "runner-certificate.sha256";

    /// <summary>What is wrong with the supervisor's folder for writing in it, or null: it must be there, be a folder and
    /// not a link (a reparse point), and be owned by SYSTEM or Administrators, as the installer creates it. A folder made
    /// by anyone else takes the rights of the folder above it, which the bot user can write to. Its access rules are not
    /// read.</summary>
    internal static string? FolderProblem(string directory)
    {
        FileAttributes attributes;
        try
        {
            attributes = File.GetAttributes(directory);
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
            owner = new DirectoryInfo(directory).GetAccessControl(AccessControlSections.Owner).GetOwner(typeof(SecurityIdentifier));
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

    /// <summary>The supervisor's log in directory when the folder passes FolderProblem; otherwise a log that writes
    /// nothing anywhere.</summary>
    internal static ISupervisorLog Log(string directory, TimeProvider time) =>
        FolderProblem(directory) is null ? FileLog(directory, time) : new NoLog();

    /// <summary>The supervisor's log file in directory, opened without following a link (ProtectedFile.OpenToAppend).
    /// The folder is not checked here: the service checks it before it writes anything.</summary>
    internal static FileSupervisorLog FileLog(string directory, TimeProvider time) =>
        new(Path.Combine(directory, LogFileName), time, open: ProtectedFile.OpenToAppend);

    /// <summary>The connection settings rpa enroll wrote, read only when SYSTEM and Administrators alone may change the
    /// file (ProtectedFile.Read). Throws InvalidDataException that says what is wrong, FileNotFoundException when it is
    /// missing.</summary>
    internal static ConnectionSettings ReadConnection(string path) => ConnectionFile.Read(ProtectedFile.Read(path));

    /// <summary>The runner's token in dataDirectory, read only when protected as the installer writes it (owned by SYSTEM
    /// or Administrators, only they and the bot user in its access list, not a link), never by following the name to
    /// another file; null otherwise, and then the dialer makes no attempt. Its form is checked by the dialer
    /// (RunnerDialer.IsRunnerToken) before it goes into a header.</summary>
    internal static Func<string?> RunnerToken(string dataDirectory, SecurityIdentifier? botUser, ISupervisorLog log) =>
        RunnerToken(dataDirectory, () => botUser, log);

    /// <summary>RunnerToken with the bot user found at each read until it is found (a domain user's account).</summary>
    internal static Func<string?> RunnerToken(string dataDirectory, Func<SecurityIdentifier?> botUser, ISupervisorLog log) =>
        RunnerFile(Path.Combine(dataDirectory, TokenFileName), "the runner's token", botUser, ProtectedFile.ReadInstalledForBotUser, log);

    /// <summary>The fingerprint the runner wrote at its start in dataDirectory, read only when protected as the runner
    /// writes it; null otherwise, and then the dialer sends nothing.</summary>
    internal static Func<string?> RunnerFingerprint(string dataDirectory, SecurityIdentifier? botUser, ISupervisorLog log) =>
        RunnerFingerprint(dataDirectory, () => botUser, log);

    /// <summary>RunnerFingerprint with the bot user found at each read until it is found (a domain user's account).</summary>
    internal static Func<string?> RunnerFingerprint(string dataDirectory, Func<SecurityIdentifier?> botUser, ISupervisorLog log) =>
        RunnerFile(Path.Combine(dataDirectory, FingerprintFileName), "the runner's certificate fingerprint", botUser, ProtectedFile.ReadForBotUser, log);

    // A file of the runner's data folder read with read (a ProtectedFile read for the bot user), or null when it is
    // missing (the runner has not started yet), refused, or there is no bot user to read it for. What is wrong is logged
    // once each time it changes, never the file's text.
    private static Func<string?> RunnerFile(string path, string what, Func<SecurityIdentifier?> botUser, Func<string, SecurityIdentifier, string> read,
        ISupervisorLog log)
    {
        string? logged = null;
        return () =>
        {
            string? problem;
            try
            {
                if (botUser() is { } account) return read(path, account);
                problem = $"install.json's {InstallFile.User} names no account of this machine or its domain that Windows can find now, so {what} is not trusted";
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
                log.Failure(null, $"The RPA Supervisor does not connect to the runner: {problem}");
            return null;
        };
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

    private sealed class NoLog : ISupervisorLog
    {
        public void Info(string message)
        {
        }

        public void Failure(SessionFailure? reason, string message)
        {
        }
    }
}
