using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Rpa.Runner.Core.Policy;

/// <summary>What has a name in the file system: nothing, a file or a folder.</summary>
public enum PathKind
{
    None,
    File,
    Folder,
}

/// <summary>The files the policy tool touches (the real file system in RpaPolicy.exe, a fake in the tests).</summary>
public interface IPolicyFiles
{
    /// <summary>The file's bytes, or null when there is no such file.</summary>
    byte[]? ReadBytes(string path);

    /// <summary>What is at the path. A link counts as what it is itself, not as what it points to.</summary>
    PathKind Kind(string path);

    /// <summary>What the runner's own start check finds wrong with the policy file and its folder (someone other than
    /// an administrator owns them or can change them); empty when it would pass.</summary>
    IReadOnlyList<string> Problems(string path);

    /// <summary>Why the runner would refuse a helper process pattern whose fixed folder this is, as it checks at start
    /// for a runner that is not an administrator (someone else can change the folder or one above it); null when it
    /// would pass.</summary>
    string? HelperFolderProblem(string folder);

    /// <summary>What is wrong with an existing backup folder: it is a link, or someone other than an administrator
    /// owns it, can change it or can create files or folders in it. Empty when the tool would use it.</summary>
    IReadOnlyList<string> BackupFolderProblems(string folder);

    /// <summary>
    /// Creates a temporary file beside the policy file, with a random name, for administrators only from before its
    /// first byte, writes the content and returns the file's path. Nothing is left when this fails.
    /// </summary>
    string CreateTemporary(string policyPath, byte[] content);

    /// <summary>Creates the backup folder, for administrators only.</summary>
    void CreateBackupFolder(string folder);

    /// <summary>What is wrong with an existing folder for change copies, as for the backup folder
    /// (<see cref="BackupFolderProblems"/>). Empty when the tool would use it.</summary>
    IReadOnlyList<string> ChangeFolderProblems(string folder);

    /// <summary>Creates the folder for change copies, for administrators only.</summary>
    void CreateChangeFolder(string folder);

    /// <summary>
    /// Creates a copy of a change file as a new file with this content (it fails when something has the name), with
    /// the owner and the access rules the folder for change copies gives. Nothing is left when this fails.
    /// </summary>
    void CreateChangeCopy(string path, byte[] content);

    /// <summary>
    /// Creates a backup as a new file with this content (it fails when something has the name), with the owner and
    /// the access rules the backup folder gives. Nothing is left when this fails.
    /// </summary>
    void CreateBackup(string backupPath, byte[] content);

    /// <summary>Puts the temporary file in the place of the policy file in one step; the policy file keeps its
    /// permissions.</summary>
    void Replace(string temporary, string policyPath);

    /// <summary>Moves a file to a name that nothing has; it fails when something has the name.</summary>
    void MoveNew(string from, string to);

    /// <summary>Gives the file the permissions its folder gives to a file created in it.</summary>
    void InheritPermissions(string path);

    /// <summary>Deletes a file; no error when nothing has the name.</summary>
    void Delete(string path);

    /// <summary>
    /// Opens a file whose path the caller chose (a change file, an application to hash), or returns null when nothing
    /// has that name. The open does not follow a link in the last name of the path and asks Windows to let a pipe's
    /// server identify the tool's user, not act as that user; what it found is reported and the tool decides
    /// (<see cref="OpenedFile.Regular"/>).
    /// </summary>
    OpenedFile? Open(string path);

    /// <summary>
    /// The device a drive letter stands for, as Windows names it: <c>\Device\HarddiskVolume3</c> for a volume,
    /// <c>\Device\LanmanRedirector\...</c> for a mapped network drive, <c>\??\C:\folder</c> for a letter that
    /// <c>subst</c> made for a folder. Null when the root is not a drive letter (<c>C:\</c>) or no such letter is
    /// there. Asking does not open the drive.
    /// </summary>
    string? DriveDevice(string root);

    /// <summary>True when Windows gives the drive's type as fixed: not a network, removable or optical drive.</summary>
    bool FixedDrive(string root);

    /// <summary>
    /// True when what has this name is a link (a junction, a symbolic link, a mount point or another reparse point),
    /// read from the name itself without following it, and also when that could not be read. False when it is a
    /// plain file or folder, or when nothing has the name.
    /// </summary>
    bool IsLink(string path);
}

/// <summary>
/// What an open of a caller-chosen path found. The tool reads <paramref name="Content"/> (through the handle that
/// was opened, not by opening the path again) only when the file is <see cref="Regular"/>.
/// </summary>
/// <param name="DiskFile">The handle is a file on a disk, not a pipe, a device or a console.</param>
/// <param name="Folder">It is a folder.</param>
/// <param name="Link">It is a link (a symbolic link or a junction), opened as the link itself.</param>
/// <param name="LocalFixedDrive">The final path of what was opened is on a local fixed drive: not on a network
/// share and not on a removable drive, also not through a link in an earlier part of the path.</param>
/// <param name="Length">Its size in bytes.</param>
public sealed record OpenedFile(bool DiskFile, bool Folder, bool Link, bool LocalFixedDrive, long Length, Stream Content) : IDisposable
{
    public bool Regular => DiskFile && !Folder && !Link && LocalFixedDrive;

    public void Dispose() => Content.Dispose();
}

/// <summary>No policy file existed when the tool checked, and something has its name at the write.</summary>
public sealed class PolicyAppearedException() : IOException("a policy file appeared while the change was being applied; nothing was written");

/// <summary>
/// What the policy tool finds out about the console it runs in (RpaPolicy.exe asks Windows; the tests give values).
/// </summary>
/// <param name="OtherProcesses">One entry for each other process attached to the tool's console: true when that
/// process is elevated, false when it is not or when that could not be read. Null when the tool has no console.</param>
/// <param name="TakesKeys">True when the tool's console has a window, the tool runs on the window station of a
/// signed-in desktop, and its input is that console. Whether the window is visible is not part of it.</param>
/// <param name="Buffer">Reads the size of the console screen buffer the tool prints into: its width in columns and
/// the rows it keeps (what can be scrolled back to). The tool calls it when it is about to ask. It gives null when
/// the tool's output is not a console (a file, a pipe).</param>
/// <param name="RunsAsSystem">True when the tool's own process token is the LocalSystem account (S-1-5-18): not an
/// administrator, not another service account, and not an identity a thread of the tool impersonates.</param>
public sealed record PolicyConsole(IReadOnlyList<bool>? OtherProcesses, bool TakesKeys, Func<(int Columns, int Rows)?> Buffer, bool RunsAsSystem)
{
    /// <summary>
    /// <c>--yes</c> and <c>--policy</c> are honoured when the tool runs as the SYSTEM account, or when it shares its
    /// console with at least one other process and every one of them is elevated. The administrator prompt never
    /// gives a process the SYSTEM account: only a program that runs as SYSTEM or as an elevated administrator (a
    /// service, a scheduled task, a management tool's agent) can start the tool so, and that program chose its
    /// arguments. Otherwise, alone in its console, without one, or beside a process that is not elevated, the tool may
    /// have been given its arguments by a program that is not an administrator's.
    /// </summary>
    public bool HonoursOptions => RunsAsSystem || (OtherProcesses is { Count: > 0 } && OtherProcesses.All(elevated => elevated));

    /// <summary>
    /// The tool waits for Enter before it exits only when no other process is attached to its console and
    /// <see cref="TakesKeys"/> holds: such a window closes with the tool. The test does not ask whether the window
    /// can be seen, so a tool alone in a console with a hidden window on a signed-in desktop waits as well. Without
    /// a console, on a window station nobody is signed in to (a service, a scheduled task that runs whether a user
    /// is signed in or not) or with input from a file or a pipe there is no wait: that input may never give a line.
    /// This decides nothing else.
    /// </summary>
    public bool ClosesWithTheTool => OtherProcesses is { Count: 0 } && TakesKeys;
}

/// <summary>
/// The policy tool's commands: <c>show</c>, <c>apply</c> and <c>allow-app</c>. A change is shown as plain lines and
/// written only after a yes (or with <c>--yes</c>). <c>apply</c> first copies the change file into a folder of its own
/// (<see cref="ChangeFolder"/>) and works from that copy. Exit codes: 0 applied or nothing to change, 1 refused or
/// invalid, 2 usage, 3 declined at the prompt.
/// </summary>
public static class PolicyCommand
{
    /// <summary>A change file larger than this is refused unread.</summary>
    public const long MaxChangeFileBytes = 256 * 1024;

    /// <summary>
    /// The most the tool prints before it asks: the first line, the summary lines and the count line together, each
    /// with one character for its line break. A longer summary is refused (a value can be six times its length when
    /// it is shown as escapes, so the limits on a change alone do not keep its summary short).
    /// </summary>
    public const int MaxSummaryLength = 8000;

    /// <summary>
    /// The narrowest console the tool asks in: one column more than its longest row
    /// (<see cref="PolicyChange.RowLength"/>), so that the console does not break a row.
    /// </summary>
    public const int MinColumns = PolicyChange.RowLength + 1;

    public const string Usage = """
        Usage: RpaPolicy show [--policy <path>]
               RpaPolicy check [--policy <path>]
               RpaPolicy apply <change.json> [--yes] [--close-on-success] [--policy <path>]
               RpaPolicy allow-app <path-to-exe> [--pin-hash] [--yes] [--policy <path>]
          show          Print the policy file
          check         Say whether the runner starts with the policy file (exit code 1 when not)
          apply         Add what a change file lists to the policy (from a copy the tool keeps in
                        policy-changes beside the policy file)
          allow-app     Add an application to the policy's allowedApps
          --pin-hash    Also pin the application file's SHA-256
          --yes         Do not ask before writing (only from an administrator console or as
                        SYSTEM)
          --close-on-success
                        In a window of its own, close it once the change is applied instead of
                        waiting for Enter (the recorder starts the tool so)
          --policy      The policy file (default %ProgramData%\RPA Runner\policy.json; only from an
                        administrator console or as SYSTEM)
        """;

    private sealed record Arguments(string Command, string? Target, string? Policy, bool Yes, bool PinHash, bool CloseOnSuccess = false)
    {
        public string PolicyPath => Policy ?? Path.Combine(RunnerOptions.DefaultDataDir(), "policy.json");
    }

    /// <summary>The folder for backups, <c>policy-backups</c> beside the policy file. It is the tool's own, for
    /// administrators only: the policy's folder may let the runner's user create files.</summary>
    public static string BackupFolder(string policyPath) =>
        Path.Combine(Path.GetDirectoryName(Path.GetFullPath(policyPath)) ?? "", "policy-backups");

    /// <summary>
    /// Why the backup folder of this policy cannot be used, or null when it can. A folder that is not there yet is
    /// fine: the tool creates it. <see cref="PolicyWrite"/> asks again when it writes.
    /// </summary>
    public static string? BackupFolderRefusal(string policyPath, IPolicyFiles files)
    {
        var folder = BackupFolder(policyPath);
        switch (files.Kind(folder))
        {
            case PathKind.None: return null;
            case PathKind.File: return $"{folder} exists and is not a folder; an administrator must check and remove it";
        }
        var problems = files.BackupFolderProblems(folder);
        return problems.Count == 0 ? null : $"the backup folder cannot be trusted: {string.Join("; ", problems)}; an administrator must check and remove it";
    }

    /// <summary>
    /// <c>policy.json.&lt;yyyyMMdd-HHmmss&gt;.bak</c> in the backup folder, or with <c>-2</c>, <c>-3</c> and so on
    /// before <c>.bak</c>: the first of these names that is not taken (by a file or by a folder).
    /// </summary>
    public static string BackupPath(string policyPath, DateTimeOffset now, Func<string, bool> taken)
    {
        var stem = Path.Combine(BackupFolder(policyPath), $"{Path.GetFileName(policyPath)}.{now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture)}");
        var backup = $"{stem}.bak";
        for (var n = 2; taken(backup); n++) backup = $"{stem}-{n}.bak";
        return backup;
    }

    /// <summary>The folder where <c>apply</c> keeps a copy of each change file it is given, <c>policy-changes</c>
    /// beside the policy file. It is the tool's own, for administrators only, as the backup folder is.</summary>
    public static string ChangeFolder(string policyPath) =>
        Path.Combine(Path.GetDirectoryName(Path.GetFullPath(policyPath)) ?? "", "policy-changes");

    /// <summary>
    /// <c>&lt;name&gt;.&lt;yyyyMMdd-HHmmss&gt;.json</c> in the change folder, where the name is the change file's without
    /// <c>.json</c> (at most 100 characters, a character Windows refuses in a file name, such as the colon of a stream,
    /// as <c>_</c>), or with <c>-2</c>, <c>-3</c> and so on before <c>.json</c>: the first of these names that is not
    /// taken.
    /// </summary>
    public static string ChangeCopyPath(string policyPath, string changeFileName, DateTimeOffset now, Func<string, bool> taken)
    {
        var name = changeFileName.EndsWith(".json", StringComparison.OrdinalIgnoreCase) ? changeFileName[..^5] : changeFileName;
        name = new string(name.Select(c => c is '<' or '>' or ':' or '"' or '/' or '\\' or '|' or '?' or '*' || char.IsControl(c) ? '_' : c).ToArray());
        if (name.Length > 100) name = name[..100];
        var stem = Path.Combine(ChangeFolder(policyPath), $"{name}.{now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture)}");
        var copy = $"{stem}.json";
        for (var n = 2; taken(copy); n++) copy = $"{stem}-{n}.json";
        return copy;
    }

    /// <summary>
    /// Writes one line (or, for the prompt, its start). Everything the tool prints goes through here: control and
    /// format characters, which could move the cursor, break the line or reorder the text, are written as
    /// <c>\uXXXX</c> (tested by rune, so a character outside the basic plane is two escapes).
    /// </summary>
    public static void Print(TextWriter output, string line, bool endLine = true)
    {
        if (endLine) output.WriteLine(Visible(line));
        else output.Write(Visible(line));
    }

    /// <summary>
    /// Writes one line in rows (<see cref="PolicyChange.Rows"/>): everything the tool prints that may repeat text
    /// from a file or from its arguments (a refusal, a failure, a line of the policy file), so that a console does
    /// not break the line and put its rest at the left edge.
    /// </summary>
    public static void PrintRows(TextWriter output, string line)
    {
        foreach (var row in PolicyChange.Rows(Visible(line))) output.WriteLine(row);
    }

    private static string Visible(string text)
    {
        var visible = new StringBuilder(text.Length);
        foreach (var rune in text.EnumerateRunes())
        {
            if (Rune.GetUnicodeCategory(rune) is UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator)
            {
                foreach (var unit in rune.ToString()) visible.Append(CultureInfo.InvariantCulture, $"\\u{(int)unit:X4}");
            }
            else visible.Append(rune.ToString());
        }
        return visible.ToString();
    }

    /// <summary>Whether the change was applied (or there was nothing to change) with nothing left for the person to
    /// read: a runner that could not be restarted is said, and then the tool waits.</summary>
    private sealed class Ending
    {
        public bool Clean { get; set; }
    }

    /// <summary>
    /// Runs one command. Whoever starts the tool chooses its arguments, and the Windows administrator prompt shows an
    /// administrator only the tool's name. So <c>--yes</c> is ignored and <c>--policy</c> is refused unless
    /// <paramref name="console"/> says the options can be honoured (<see cref="PolicyConsole.HonoursOptions"/>):
    /// the change to the runner's own policy is then still shown and asked about. As SYSTEM with nobody to answer
    /// (<see cref="PolicyConsole.TakesKeys"/> false), a change without <c>--yes</c> is refused instead of asked about,
    /// so that the tool does not wait for an answer that never comes. <c>--close-on-success</c> needs no
    /// such console: it only leaves out the wait for Enter after a clean apply, whose summary the person has read and
    /// answered; after anything else the tool still waits.
    /// </summary>
    public static int Run(string[] args, TextReader input, TextWriter output, IPolicyFiles files, Action restartRunner, PolicyConsole console)
    {
        int code;
        var ending = new Ending();
        try
        {
            code = Command(args, input, output, files, restartRunner, console, ending);
        }
        catch (Exception e)
        {
            // Refusals and anything unforeseen end the same way: the message, no stack trace, exit 1.
            code = Fail(output, e.Message);
            ending.Clean = false;
        }
        var closeOnSuccess = code == 0 && ending.Clean && Parse(args)?.CloseOnSuccess == true;
        if (console.ClosesWithTheTool && !closeOnSuccess)
        {
            // The tool's own window closes when it exits; without this nothing it printed could be read.
            Print(output, "Press Enter to close.");
            input.ReadLine();
        }
        return code;
    }

    private static int Command(string[] args, TextReader input, TextWriter output, IPolicyFiles files, Action restartRunner, PolicyConsole console, Ending ending)
    {
        if (args is ["--help"] or ["-h"] or ["/?"])
        {
            PrintUsage(output);
            return 0;
        }
        if (Parse(args) is not { } arguments)
        {
            PrintUsage(output);
            return 2;
        }
        if (!console.HonoursOptions)
        {
            if (arguments.Policy is not null) return Fail(output, "--policy needs an administrator console or the SYSTEM account");
            if (arguments.Yes)
            {
                Print(output, "--yes is ignored: start RpaPolicy from an administrator console or as SYSTEM");
                arguments = arguments with { Yes = false };
            }
        }
        return arguments.Command switch
        {
            "show" => Show(arguments.PolicyPath, output, files),
            "check" => Check(arguments.PolicyPath, output, files),
            "apply" => Change(CopiedChange(arguments.Target!, arguments.PolicyPath, files), arguments, input, output, files, restartRunner, console, ending),
            _ => Change(AllowApp(arguments, files), arguments, input, output, files, restartRunner, console, ending),
        };
    }

    private static void PrintUsage(TextWriter output)
    {
        foreach (var line in Usage.ReplaceLineEndings("\n").Split('\n')) Print(output, line);
    }

    /// <summary>The command, its one file argument (none for show) and its options, or null for anything else.</summary>
    private static Arguments? Parse(string[] args)
    {
        if (args.Length == 0 || args[0] is not ("show" or "check" or "apply" or "allow-app")) return null;
        var command = args[0];
        var reads = command is "show" or "check";
        string? target = null, policy = null;
        bool yes = false, pinHash = false, closeOnSuccess = false;
        for (var i = 1; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--policy" when i + 1 < args.Length: policy = args[++i]; break;
                case "--yes" when !reads: yes = true; break;
                case "--pin-hash" when command == "allow-app": pinHash = true; break;
                case "--close-on-success" when command == "apply": closeOnSuccess = true; break;
                case var a when !a.StartsWith("--", StringComparison.Ordinal) && target is null && !reads: target = a; break;
                default: return null;
            }
        }
        if (target is null && !reads) return null;
        return new Arguments(command, target, policy, yes, pinHash, closeOnSuccess);
    }

    private static int Fail(TextWriter output, string message)
    {
        PrintRows(output, message);
        return 1;
    }

    private static int Show(string policyPath, TextWriter output, IPolicyFiles files)
    {
        if (ExistingPolicy(policyPath, files) is not { } bytes) return Fail(output, $"Policy file not found: {policyPath}");
        var text = Text(bytes, bytes.Length);
        Print(output, $"Policy file: {policyPath}");
        // The file's own line breaks stay; anything else that is not plain text inside a line is shown as an escape,
        // and a long line is printed in rows.
        foreach (var line in text.TrimEnd('\r', '\n').Split('\n')) PrintRows(output, line.TrimEnd('\r'));
        PolicyChange.Parse(text, policyPath);
        return 0;
    }

    /// <summary>
    /// The runner's own start checks of the policy file, before anything is changed (the installer runs this before an
    /// upgrade): who can change the file and its folder, its text, and the fixed folders of its helper process patterns.
    /// A refusal is the runner's sentence (Run prints it, exit code 1). No file is nothing to check: the runner's
    /// installer writes one.
    /// </summary>
    private static int Check(string policyPath, TextWriter output, IPolicyFiles files)
    {
        if (ExistingPolicy(policyPath, files) is not { } bytes)
        {
            Print(output, $"There is no policy file at {policyPath} to check.");
            return 0;
        }
        RunnerPolicy.Parse(Text(bytes, bytes.Length), policyPath).CheckHelperFolders(files.HelperFolderProblem, policyPath);
        PrintRows(output, $"The runner can start with the policy at {policyPath}.");
        return 0;
    }

    /// <summary>
    /// The policy file's bytes, or null when there is none. A file that is there is used only when the runner's own
    /// start check passes it: a user who is not an administrator may be able to create the file where none exists, and
    /// the tool would otherwise merge that file and write it back as an administrator's.
    /// </summary>
    private static byte[]? ExistingPolicy(string path, IPolicyFiles files)
    {
        var kind = files.Kind(path);
        if (kind == PathKind.Folder)
            throw new RunnerPolicy.InvalidPolicyException($"{path} is a folder, not a policy file; an administrator must check and remove it");
        if (kind == PathKind.None) return null;
        var problems = files.Problems(path);
        if (problems.Count > 0)
            throw new RunnerPolicy.InvalidPolicyException($"the existing policy file cannot be trusted: {string.Join("; ", problems)}; an administrator must check and replace it");
        return files.ReadBytes(path);
    }

    /// <summary>A file's text: UTF-8, unless its first bytes are the byte order mark of another encoding (as the
    /// runner reads its policy file).</summary>
    private static string Text(byte[] bytes, int count)
    {
        using var reader = new StreamReader(new MemoryStream(bytes, 0, count), Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return reader.ReadToEnd();
    }

    /// <summary>
    /// A file whose path the caller chose, opened once, or null when nothing has the name. Whoever started the tool
    /// may not be an administrator, and the tool opens the file elevated. The path is looked at first
    /// (<see cref="RefuseUnlessPlain"/>); then the file is opened and used only when what was opened is a regular
    /// file on a local fixed drive (not a pipe or a device, a folder, a link, or a file on a network share or a
    /// removable drive), which also covers a path that changed between the look and the open. The refusal names the
    /// path as the caller gave it and nothing else.
    /// </summary>
    private static OpenedFile? CallerFile(string path, string given, IPolicyFiles files)
    {
        RefuseUnlessPlain(path, given, files);
        var file = files.Open(path);
        if (file is null || file.Regular) return file;
        file.Dispose();
        throw new RunnerPolicy.InvalidPolicyException($"{given} is not a regular file on a local drive");
    }

    /// <summary>
    /// Refuses a path the caller chose from the path alone, before it is opened or written into the policy. Its
    /// drive must be a letter that is a volume of its own with the drive type "fixed": a mapped network drive, a
    /// removable drive and a letter that <c>subst</c> made for a folder are refused (the letter's device is asked
    /// first, which does not open the drive, and the drive type only for a letter that names a device of its own).
    /// Then each name of the full path is asked about, from the drive downward, and the first one that is a link (a
    /// junction, a symbolic link, a mount point) is refused: an open would follow such a link to wherever it leads,
    /// a network share included, and a policy entry under such a path would name whatever the link points to later.
    /// Nothing is asked about past the first link. The refusal names the path as the caller gave it.
    /// </summary>
    private static void RefuseUnlessPlain(string full, string given, IPolicyFiles files)
    {
        var root = Path.GetPathRoot(full) ?? "";
        var plain = files.DriveDevice(root) is { } device && device.StartsWith(@"\Device\", StringComparison.Ordinal) && files.FixedDrive(root);
        var at = root;
        foreach (var name in full[root.Length..].Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries))
        {
            if (!plain) break;
            // Not Path.Combine: a name with a colon in it would be taken for a path of its own.
            at = Path.Join(at, name);
            plain = !files.IsLink(at);
        }
        if (!plain) throw new RunnerPolicy.InvalidPolicyException($"{given} is not a regular file on a local drive");
    }

    /// <summary>
    /// The change file's bytes. A UNC or device path is refused on its text, before anything is opened. The size is
    /// checked before the file is read, and no more than the limit is read whatever the size says.
    /// </summary>
    private static byte[] ChangeFile(string path, IPolicyFiles files)
    {
        var full = RunnerPolicy.IsUncOrDevice(path) ? path : Path.GetFullPath(path);
        if (RunnerPolicy.IsUncOrDevice(full)) throw new RunnerPolicy.InvalidPolicyException("the change file must be on a local drive");
        using var file = CallerFile(full, path, files) ?? throw new FileNotFoundException($"Change file not found: {path}");
        if (file.Length > MaxChangeFileBytes) throw new RunnerPolicy.InvalidPolicyException("the change file is larger than 256 KiB");
        var bytes = new byte[MaxChangeFileBytes + 1];
        var read = file.Content.ReadAtLeast(bytes, bytes.Length, throwOnEndOfStream: false);
        if (read > MaxChangeFileBytes) throw new RunnerPolicy.InvalidPolicyException("the change file is larger than 256 KiB");
        return bytes[..read];
    }

    /// <summary>
    /// The text of the change that <c>apply</c> shows and applies. The change file is read once (<see cref="ChangeFile"/>)
    /// and copied as a new file into the change folder, which the tool creates for administrators only when it is
    /// missing and uses only when it can trust it, looked at after it was created (as the backup folder); then the copy
    /// is read. The change file may sit in a folder its user can change: what it holds after the copy changes nothing.
    /// The copy stays, as a record of what the tool was given. The text is read as UTF-8 unless it starts with the
    /// byte order mark of another encoding.
    /// </summary>
    private static string CopiedChange(string path, string policyPath, IPolicyFiles files)
    {
        var bytes = ChangeFile(path, files);
        var folder = ChangeFolder(policyPath);
        Copying(folder, () => { if (files.Kind(folder) == PathKind.None) files.CreateChangeFolder(folder); });
        switch (files.Kind(folder))
        {
            case PathKind.Folder when files.ChangeFolderProblems(folder) is { Count: > 0 } problems:
                throw new RunnerPolicy.InvalidPolicyException($"the change folder cannot be trusted: {string.Join("; ", problems)}; an administrator must check and remove it");
            case PathKind.Folder:
                break;
            default:
                throw new RunnerPolicy.InvalidPolicyException($"{folder} exists and is not a folder; an administrator must check and remove it");
        }
        var copy = ChangeCopyPath(policyPath, Path.GetFileName(path), DateTimeOffset.Now, name => files.Kind(name) != PathKind.None);
        byte[]? copied = null;
        Copying(folder, () =>
        {
            files.CreateChangeCopy(copy, bytes);
            copied = files.ReadBytes(copy) ?? throw new IOException("the copy is not there");
        });
        return Text(copied!, copied!.Length);
    }

    /// <summary>Runs a step of the copy; a failure says that nothing was changed.</summary>
    private static void Copying(string folder, Action step)
    {
        try
        {
            step();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new IOException($"The change file could not be copied to {folder}: {e.Message.TrimEnd('.')}. Nothing was changed.", e);
        }
    }

    /// <summary>
    /// The change that allows one application: its file name, its full path and, when asked, its hash. Whoever started
    /// the tool chose the path. A UNC or device path (opening one makes the elevated tool sign in to a server, or read
    /// a device) and a short (8.3) name are refused on the text as given, before the tool resolves or opens the path;
    /// the full path is tested again. With or without a hash, the path must be on a fixed drive of its own and hold
    /// no link (<see cref="RefuseUnlessPlain"/>), so the entry is written under the application's real location.
    /// The hash is taken from a regular file on a local drive (<see cref="CallerFile"/>), read as a stream.
    /// </summary>
    private static string AllowApp(Arguments arguments, IPolicyFiles files)
    {
        var target = arguments.Target!;
        PolicyChange.RefuseShortName(target);
        var path = RunnerPolicy.IsUncOrDevice(target) ? target : Path.GetFullPath(target);
        // The parser's own words for such a path in a change file.
        if (RunnerPolicy.IsUncOrDevice(path))
            throw new RunnerPolicy.InvalidPolicyException("the change: allowedApps[].path must be an absolute local path (no UNC or device paths)");
        var app = new Dictionary<string, string> { ["exe"] = Path.GetFileName(path), ["path"] = path };
        if (arguments.PinHash)
        {
            using var file = CallerFile(path, target, files) ?? throw new FileNotFoundException($"Application file not found: {target}");
            app["sha256"] = Convert.ToHexString(SHA256.HashData(file.Content));
        }
        else
        {
            RefuseUnlessPlain(path, target, files);
        }
        return JsonSerializer.Serialize(new Dictionary<string, object> { ["allowedApps"] = new[] { app } });
    }

    private static int Change(string change, Arguments arguments, TextReader input, TextWriter output, IPolicyFiles files, Action restartRunner, PolicyConsole console, Ending ending)
    {
        var before = ExistingPolicy(arguments.PolicyPath, files);
        var current = before is null ? null : Text(before, before.Length);
        // Only an existing policy is backed up. A backup folder that cannot be used is said now, not after the
        // administrator has read the summary and answered.
        if (current is not null && BackupFolderRefusal(arguments.PolicyPath, files) is { } refusal) return Fail(output, refusal);
        var first = $"Creating a new policy at {arguments.PolicyPath}.";
        if (current is not null)
        {
            var today = PolicyChange.Parse(current, "the current policy");
            first = $"Changing the policy at {arguments.PolicyPath} ({today.AllowedApps.Count} app(s), {today.HelperProcesses.Count} helper process pattern(s) today).";
        }
        Print(output, first);

        var result = PolicyChange.Apply(current ?? "", change);
        // How to protect an app the policy had without write controls: said for a change file (the recorder's), not
        // for allow-app, which is the way to allow an app without them.
        var notes = arguments.Command == "apply" ? result.Notes.SelectMany(PolicyChange.Rows).ToList() : [];
        if (result.Summary.Count == 0)
        {
            Print(output, "Nothing to change.");
            foreach (var row in notes) Print(output, row);
            // A note is something left to read: a window of its own then waits for Enter.
            ending.Clean = notes.Count == 0;
            return 0;
        }
        // The runner would not start with a helper pattern whose folder others can change: refused before anything is
        // written, in the runner's own words.
        RunnerPolicy.Parse(result.Json, arguments.PolicyPath).CheckHelperFolders(files.HelperFolderProblem, arguments.PolicyPath);
        // The notes come first: the lines that widen what may run stay below them, near the prompt.
        var rows = notes.Concat(PolicyChange.Printed(result.Summary)).ToList();
        if (rows.Prepend(Visible(first)).Sum(row => row.Length + 1) > MaxSummaryLength)
            return Fail(output, $"the summary of this change would be longer than {MaxSummaryLength} characters; split it into smaller changes");
        // A management tool runs the tool as SYSTEM where nobody can type: a console of its own nobody sees, whose
        // input may never give a line. Without --yes it is refused at once, before the window or the input is used.
        if (!arguments.Yes && console.RunsAsSystem && !console.TakesKeys)
        {
            return Fail(output, "As SYSTEM with nobody to answer, the tool does not ask: run the command again with --yes to apply the change. Nothing was changed.");
        }
        if (!arguments.Yes && console.Buffer() is { } buffer)
        {
            // The tool is about to ask, and whoever started it may have chosen the size of its console's buffer: a
            // buffer of a few rows keeps only the last lines. What the buffer must hold is counted as a console
            // MinColumns wide shows it (a line of that length or more takes a further row), plus the prompt's row.
            var needed = rows.Prepend(Visible(first)).Sum(row => row.Length / MinColumns + 1) + 1;
            if (buffer.Columns < MinColumns || buffer.Rows < needed)
            {
                return Fail(output, $"This window cannot show the whole summary (it needs {needed} rows and {MinColumns} columns). " +
                                    "Start RpaPolicy from an administrator console and run the command again.");
            }
        }
        foreach (var row in rows) Print(output, row);
        if (!arguments.Yes)
        {
            Print(output, "Apply these changes? [y/N] ", endLine: false);
            output.Flush();
            if (input.ReadLine()?.Trim().ToLowerInvariant() is not ("y" or "yes")) return 3;
        }
        // A write that fails or is refused ends here with its own message (Run prints it): PolicyWrite says what
        // happened to the policy file, and the runner is not restarted.
        PolicyWrite.Write(files, arguments.PolicyPath, result.Json, before, DateTimeOffset.Now);
        var problems = files.Problems(arguments.PolicyPath);
        if (problems.Count > 0)
        {
            return Fail(output, $"The policy file was written, but the runner will not start with it: {string.Join("; ", problems)}. " +
                                "The policy file and its folder must be changeable by administrators only.");
        }
        try
        {
            restartRunner();
        }
        catch (Exception e)
        {
            PrintRows(output, $"Policy updated, but the runner could not be restarted: {e.Message.TrimEnd('.')}. Restart it by hand.");
            return 0;
        }
        Print(output, "Policy updated. The runner restarts within 10 seconds and uses the new policy.");
        ending.Clean = true;
        return 0;
    }
}
