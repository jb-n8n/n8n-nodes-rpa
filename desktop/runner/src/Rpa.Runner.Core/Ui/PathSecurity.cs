using System.Security.Cryptography;
using System.Text;

namespace Rpa.Runner.Core.Ui;

/// <summary>File system protections the platform provides: private directories, and whether the runner's own user
/// could replace a file (then it is not really pinned).</summary>
public interface IPathSecurity
{
    /// <summary>Creates the directory so that only the runner's user, SYSTEM and administrators can use it. An existing
    /// directory is left as it is (an administrator may have prepared it).</summary>
    void CreatePrivateDirectory(string path);

    /// <summary>True when the runner's user can modify or replace the file (write it, or write its directory).</summary>
    bool IsWritableByRunnerUser(string file);

    /// <summary>
    /// Why someone other than an administrator (or SYSTEM) could put a program at the path or change the one there, in
    /// words that name who and where; null when only administrators can. A file: who owns it, or may write, delete or
    /// re-permission it. A folder: who owns it, or may create, delete or re-permission files and folders in it, or may
    /// delete, rename or re-permission it or a folder above it; a folder that does not exist yet is judged by the
    /// nearest one above it that does. Permissions that cannot be read are a reason as well.
    /// </summary>
    string? NonAdminWriteAccess(string path);

    /// <summary>Writes text (UTF-8) as the whole of path, a file only the runner's user, SYSTEM and administrators can
    /// use: written to a new file of a random name beside it (created only when no file has that name), then moved over
    /// path, so a reader sees the old file or the new one, never part of one.</summary>
    void WritePrivateFile(string path, string text);

    /// <summary>The name beside path that WritePrivateFile writes through: path.&lt;8 random hex&gt;.new.</summary>
    public static string TemporaryName(string path) => $"{path}.{Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant()}.new";
}

/// <summary>Non-Windows: directories with mode 0700. The writable checks are Windows-only (the runner runs there), so
/// they report nothing.</summary>
public sealed class DefaultPathSecurity : IPathSecurity
{
    public void CreatePrivateDirectory(string path)
    {
        if (Directory.Exists(path)) return;
        Directory.CreateDirectory(path);
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    public bool IsWritableByRunnerUser(string file) => false;

    public string? NonAdminWriteAccess(string path) => null;

    public void WritePrivateFile(string path, string text)
    {
        var temporary = IPathSecurity.TemporaryName(path);
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        using (var stream = new FileStream(temporary, options)) stream.Write(new UTF8Encoding(false).GetBytes(text));
        File.Move(temporary, path, overwrite: true);
    }
}
