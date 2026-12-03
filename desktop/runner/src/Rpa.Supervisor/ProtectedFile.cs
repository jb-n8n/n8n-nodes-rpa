using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Rpa.Supervisor;

/// <summary>
/// A file only SYSTEM and Administrators may open (connection.json, which decides where the machine connects): owned by
/// Administrators, nothing inherited from its folder. The rule is the machine key's (MachineKey.AccessProblem) with the
/// accounts SYSTEM and Administrators. Write never takes over a file someone else made: it writes a new file of a random
/// name, checks that file's owner, access list and names, moves it into place only when they are right (so a file that
/// is wrong never replaces the one there), then reads them back at the name. Read checks them on the handle it
/// reads from, so a file anyone else may change is never read; the name is opened without following a link, and a link
/// or a file with a second name (a hard link) is refused, so the name cannot lead to another file.
/// </summary>
[SupportedOSPlatform("windows")]
internal static class ProtectedFile
{
    internal const string SecurityDescriptor = "O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)";

    internal static readonly IReadOnlyList<SecurityIdentifier> Accounts =
        [new(WellKnownSidType.LocalSystemSid, null), new(WellKnownSidType.BuiltinAdministratorsSid, null)];

    /// <summary>Writes text (UTF-8) to path for SYSTEM and Administrators only. The new file gets a name nobody can
    /// know before (path.&lt;8 random hex&gt;.new), is created only if no file has that name, and replaces path only
    /// when it is protected: when it is not, it is removed and IOException says path was not written (path stays as it
    /// was). Throws IOException when path is not protected after the move, after removing the file it wrote.</summary>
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
            string? made;
            using (var written = OpenNotFollowing(temporary))
                made = Problem(written);
            if (made is not null) throw new IOException($"{path} was not written: the new file was not protected ({made}). {path} stays as it was.");
            File.Move(temporary, path, overwrite: true);
        }
        catch
        {
            File.Delete(temporary);
            throw;
        }
        string? problem;
        using (var written = OpenNotFollowing(path))
            problem = Problem(written);
        if (problem is null) return;
        File.Delete(path);
        throw new IOException($"{path} was not protected after it was written: {problem}. It was removed.");
    }

    /// <summary>The text of path (UTF-8), read only when the file is protected as Write makes it. Throws
    /// InvalidDataException that says what is wrong when it is not, FileNotFoundException when it is missing.</summary>
    internal static string Read(string path) =>
        ReadChecked(path, Accounts, null, problem => $"{path} is not protected as rpa enroll writes it: {problem}. It was not read. Enroll the machine anew: release its name on RPA Control's side (control release <name>), then run rpa enroll.");

    /// <summary>The text of a file the runner writes for the RPA Supervisor (its certificate fingerprint), read only when
    /// it is protected as the runner writes it: owned by SYSTEM, Administrators or the bot user, its protected access
    /// list allowing SYSTEM, Administrators and the bot user only. Throws InvalidDataException that says what is wrong
    /// when it is not, FileNotFoundException when it is missing.</summary>
    internal static string ReadForBotUser(string path, SecurityIdentifier botUser) =>
        ReadChecked(path, [.. Accounts, botUser], botUser, problem => $"{path} is not protected as the runner writes it: {problem}. It was not read.");

    /// <summary>The text of a file the installer writes for the runner (the runner's token), read only when it is
    /// protected as the installer writes it: owned by SYSTEM or Administrators, its protected access list allowing
    /// SYSTEM, Administrators and the bot user only. Throws InvalidDataException that says what is wrong when it is not,
    /// FileNotFoundException when it is missing.</summary>
    internal static string ReadInstalledForBotUser(string path, SecurityIdentifier botUser) =>
        ReadChecked(path, [.. Accounts, botUser], null, problem => $"{path} is not protected as the installer writes it: {problem}. It was not read.");

    // The files read here are a few hundred bytes; a larger one is not one of them.
    internal const int MaxReadBytes = 64 * 1024;

    private static string ReadChecked(string path, IReadOnlyList<SecurityIdentifier> accounts, SecurityIdentifier? alsoOwner, Func<string, string> refusal)
    {
        using var stream = OpenNotFollowing(path);
        if (Problem(stream, accounts, alsoOwner) is { } problem) throw new InvalidDataException(refusal(problem));
        if (stream.Length > MaxReadBytes) throw new InvalidDataException(refusal($"it is larger than {MaxReadBytes / 1024} KiB"));
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
        return reader.ReadToEnd();
    }

    // The file of that name itself, for reading: a link is opened as the link (FILE_FLAG_OPEN_REPARSE_POINT), not as
    // what it points to, so Problem sees it on the handle, and the file checked is the file read.
    private static FileStream OpenNotFollowing(string path)
    {
        var handle = CreateFileW(path, GenericRead, FileShare.Read, IntPtr.Zero, FileMode.Open, OpenReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            var error = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (error is FileNotFound or PathNotFound) throw new FileNotFoundException($"{path} does not exist.", path);
            if (error is AccessDenied) throw new UnauthorizedAccessException($"{path} could not be opened: {new Win32Exception(error).Message}");
            throw new IOException($"{path} could not be opened: {new Win32Exception(error).Message}");
        }
        return new FileStream(handle, FileAccess.Read);
    }

    /// <summary>path opened at its end for writing, made when missing, without following a link: a link at the name (a
    /// reparse point) or a file with a second name (a hard link) is refused with IOException before anything is written.
    /// For the RPA Supervisor's log, in its own folder.</summary>
    internal static FileStream OpenToAppend(string path)
    {
        var handle = CreateFileW(path, GenericWrite | ReadAttributes, FileShare.Read, IntPtr.Zero, FileMode.OpenOrCreate, OpenReparsePoint, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            var error = Marshal.GetLastWin32Error();
            handle.Dispose();
            // With the error as its HResult, so that the log tries again after a sharing violation (RotatingLogFile).
            throw new IOException($"{path} could not be opened: {new Win32Exception(error).Message}", unchecked((int)0x80070000) | error);
        }
        if (NameProblem(handle) is { } problem)
        {
            handle.Dispose();
            throw new IOException($"{path} was not written: {problem}.");
        }
        var stream = new FileStream(handle, FileAccess.Write);
        stream.Seek(0, SeekOrigin.End);
        return stream;
    }

    // A link, or a file with more than one name, seen on the handle: either lets the name lead to a file someone chose.
    private static string? NameProblem(SafeFileHandle handle)
    {
        if (!GetFileInformationByHandle(handle, out var information))
            return $"its attributes could not be read ({new Win32Exception(Marshal.GetLastWin32Error()).Message})";
        if ((information.FileAttributes & (uint)FileAttributes.ReparsePoint) != 0) return "it is a link (a reparse point)";
        if (information.NumberOfLinks != 1) return $"it has {information.NumberOfLinks} names (a hard link)";
        return null;
    }

    // The owner and access list of the file open on stream (the file read, not what the name points to later), and the
    // file not being a link or having a second name.
    private static string? Problem(FileStream stream, IReadOnlyList<SecurityIdentifier>? accounts = null, SecurityIdentifier? alsoOwner = null)
    {
        if (NameProblem(stream.SafeFileHandle) is { } name) return name;
        var binary = stream.GetAccessControl().GetSecurityDescriptorBinaryForm();
        return MachineKey.AccessProblem(new RawSecurityDescriptor(binary, 0), accounts ?? Accounts, alsoOwner);
    }

    private const uint GenericRead = 0x80000000;
    private const uint GenericWrite = 0x40000000;
    // What GetFileInformationByHandle needs, which GENERIC_WRITE does not give.
    private const uint ReadAttributes = 0x80;
    private const uint OpenReparsePoint = 0x00200000;
    private const int FileNotFound = 2;
    private const int PathNotFound = 3;
    private const int AccessDenied = 5;

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare share, IntPtr security, FileMode mode, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);
}
