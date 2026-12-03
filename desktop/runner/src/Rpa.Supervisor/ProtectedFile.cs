using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Rpa.Supervisor;

/// <summary>
/// A file only SYSTEM and Administrators may open (connection.json, which decides where the machine connects): owned by
/// Administrators, nothing inherited from its folder. The rule is the machine key's (MachineKey.AccessProblem) with the
/// accounts SYSTEM and Administrators. Write never takes over a file someone else made: it writes a new file of a random
/// name and moves it into place, then reads the file's owner and access list back. Read checks them on the handle it
/// reads from, so a file anyone else may change is never read.
/// </summary>
[SupportedOSPlatform("windows")]
internal static class ProtectedFile
{
    internal const string SecurityDescriptor = "O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)";

    internal static readonly IReadOnlyList<SecurityIdentifier> Accounts =
        [new(WellKnownSidType.LocalSystemSid, null), new(WellKnownSidType.BuiltinAdministratorsSid, null)];

    /// <summary>Writes text (UTF-8) to path for SYSTEM and Administrators only. The new file gets a name nobody can
    /// know before (path.&lt;8 random hex&gt;.new), is created only if no file has that name, and replaces path. Throws
    /// IOException when path is not protected afterwards, after removing the file it wrote.</summary>
    internal static void Write(string path, string text)
    {
        var security = new FileSecurity();
        security.SetSecurityDescriptorSddlForm(SecurityDescriptor);
        var temporary = $"{path}.{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}.new";
        using (var stream = new FileInfo(temporary).Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096, FileOptions.None, security))
        {
            var bytes = new UTF8Encoding(false).GetBytes(text);
            stream.Write(bytes, 0, bytes.Length);
        }
        try
        {
            File.Move(temporary, path, overwrite: true);
        }
        catch
        {
            File.Delete(temporary);
            throw;
        }
        string? problem;
        using (var written = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            problem = Problem(path, written);
        if (problem is null) return;
        File.Delete(path);
        throw new IOException($"{path} was not protected after it was written: {problem}. It was removed.");
    }

    /// <summary>The text of path (UTF-8), read only when the file is protected as Write makes it. Throws
    /// InvalidDataException that says what is wrong when it is not, FileNotFoundException when it is missing.</summary>
    internal static string Read(string path) =>
        ReadChecked(path, Accounts, null, problem => $"{path} is not protected as rpa enroll writes it: {problem}. It was not read; run rpa enroll again.");

    /// <summary>The text of a file the runner writes for the RPA Supervisor (its certificate fingerprint), read only when
    /// it is protected as the runner writes it: owned by SYSTEM, Administrators or the bot user, its protected access
    /// list allowing SYSTEM, Administrators and the bot user only. Throws InvalidDataException that says what is wrong
    /// when it is not, FileNotFoundException when it is missing.</summary>
    internal static string ReadForBotUser(string path, SecurityIdentifier botUser) =>
        ReadChecked(path, [.. Accounts, botUser], botUser, problem => $"{path} is not protected as the runner writes it: {problem}. It was not read.");

    private static string ReadChecked(string path, IReadOnlyList<SecurityIdentifier> accounts, SecurityIdentifier? alsoOwner, Func<string, string> refusal)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (Problem(path, stream, accounts, alsoOwner) is { } problem) throw new InvalidDataException(refusal(problem));
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
        return reader.ReadToEnd();
    }

    // The owner and access list of the file open on stream (the file read, not what the name points to later), and the
    // name not being a link.
    private static string? Problem(string path, FileStream stream, IReadOnlyList<SecurityIdentifier>? accounts = null, SecurityIdentifier? alsoOwner = null)
    {
        if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) return "it is a link (a reparse point)";
        var binary = stream.GetAccessControl().GetSecurityDescriptorBinaryForm();
        return MachineKey.AccessProblem(new RawSecurityDescriptor(binary, 0), accounts ?? Accounts, alsoOwner);
    }
}
