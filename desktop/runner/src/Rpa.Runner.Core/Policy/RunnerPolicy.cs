using System.Text.Json;
using System.Text.Json.Serialization;
using Rpa.Runner.Core.Protocol;

namespace Rpa.Runner.Core.Policy;

/// <summary>
/// The local policy file (the floor n8n cannot lower): allowed applications, helper processes, write controls, gated
/// keys, the file size limit and whether a run may read the clipboard. Read once at start. Unknown fields are refused
/// so a misspelt key cannot silently switch a check off.
/// </summary>
public sealed class RunnerPolicy
{
    public const long DefaultMaxFileBytes = 20 * 1024 * 1024;

    /// <summary>The largest file one file.retrieve answer can carry: its base64 (48 MiB) plus the JSON stays well under
    /// the 72 MiB message limit of the engine's client and of RPA Control's data channels.</summary>
    public const long MaxFileBytesCeiling = 36L * 1024 * 1024;

    public IReadOnlyList<AllowedApp> AllowedApps { get; init; } = [];
    public IReadOnlyList<WriteControl> WriteControls { get; init; } = [];
    public IReadOnlyList<KeyChord> GatedKeys { get; init; } = [];
    public long MaxFileBytes { get; init; } = DefaultMaxFileBytes;
    public IReadOnlyList<HelperProcess> HelperProcesses { get; init; } = [];

    /// <summary><c>clipboardRead</c> (default false): whether clipboard.read may read the clipboard's text.</summary>
    public bool ClipboardRead { get; init; }

    /// <summary>
    /// An application app.launch may start. <c>exe</c> is the file name that app.launch requests and window checks match
    /// (case-insensitive). The fields beyond the contract's example are required or optional as follows:
    /// <c>path</c> (required) pins the absolute local path, the only file launched for this entry (never a UNC or device
    /// path); <c>sha256</c> (optional) pins the file's hash; <c>allowedArgs</c> (optional) lists the exact argument lists
    /// app.launch may pass (none otherwise); <c>allowUserWritable</c> (optional, default false) permits a path the
    /// runner's own user can modify (otherwise refused, since anything the runner user can replace is not pinned).
    /// </summary>
    public sealed record AllowedApp(string Exe, string Path, string? Sha256, IReadOnlyList<IReadOnlyList<string>> AllowedArgs, bool AllowUserWritable);

    public sealed record WriteControl(string Exe, string AutomationId);

    /// <summary>
    /// A process an allowed app starts to host its UI (a WebView2 app's <c>msedgewebview2.exe</c>). It counts as the
    /// run's only while it descends from a process the run launched, and app.launch never starts it. <c>pathPattern</c>
    /// is an absolute local path ending in <c>exe</c> with exactly one segment that is <c>*</c>, which matches any one
    /// folder name (the runtime's version folder, which changes on every update). Only administrators may be able to
    /// change the pattern's fixed folder (<see cref="CheckHelperFolders"/>) and the folders and program a match finds
    /// (<see cref="HelperPlacesOf"/>).
    /// </summary>
    public sealed record HelperProcess(string Exe, string PathPattern)
    {
        internal string[] Segments { get; } = SplitPath(PathPattern);

        private int Star => Array.IndexOf(Segments, "*");

        /// <summary>The pattern's fixed folder: the one that holds the folder written as <c>*</c>.</summary>
        public string Folder => JoinPath(Segments, Star);

        /// <summary>Where a program this pattern matches comes from: each folder from the one in place of <c>*</c> down
        /// to the program's own, then the program. Empty when the pattern does not match the path.</summary>
        internal IEnumerable<string> PlacesOf(string fullPath)
        {
            if (!Matches(fullPath)) yield break;
            var parts = SplitPath(fullPath);
            for (var end = Star + 1; end < parts.Length; end++) yield return JoinPath(parts, end);
            yield return fullPath;
        }

        public bool Matches(string fullPath)
        {
            var parts = SplitPath(fullPath);
            if (parts.Length != Segments.Length) return false;
            for (var i = 0; i < parts.Length; i++)
            {
                if (Segments[i] == "*")
                {
                    if (parts[i].Length == 0 || parts[i] is "." or "..") return false;
                }
                else if (!string.Equals(Segments[i], parts[i], StringComparison.OrdinalIgnoreCase)) return false;
            }
            return true;
        }
    }

    private static string[] SplitPath(string path) =>
        path.Split([System.IO.Path.DirectorySeparatorChar, System.IO.Path.AltDirectorySeparatorChar]);

    /// <summary>The folder made of the first <paramref name="count"/> segments; the root itself when that is one segment
    /// ("C:" is "C:\", and on Linux "" is "/").</summary>
    private static string JoinPath(string[] segments, int count)
    {
        var folder = string.Join(System.IO.Path.DirectorySeparatorChar, segments[..count]);
        return count == 1 ? folder + System.IO.Path.DirectorySeparatorChar : folder;
    }

    private sealed class FileShape
    {
        public List<AppShape>? AllowedApps { get; set; }
        public List<WriteShape>? WriteControls { get; set; }
        public List<string>? GatedKeys { get; set; }
        public long? MaxFileBytes { get; set; }
        public List<HelperShape>? HelperProcesses { get; set; }
        public bool? ClipboardRead { get; set; }
    }

    private sealed class HelperShape
    {
        public string? Exe { get; set; }
        public string? PathPattern { get; set; }
    }

    private sealed class AppShape
    {
        public string? Exe { get; set; }
        public string? Path { get; set; }
        public string? Sha256 { get; set; }
        public List<List<string>>? AllowedArgs { get; set; }
        public bool? AllowUserWritable { get; set; }
    }

    private sealed class WriteShape
    {
        public string? Exe { get; set; }
        public string? AutomationId { get; set; }
    }

    private static readonly JsonSerializerOptions FileOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true,
    };

    /// <summary>Thrown for a policy file the runner refuses to start with.</summary>
    public sealed class InvalidPolicyException(string message) : Exception(message);

    public static RunnerPolicy Load(string path)
    {
        if (!File.Exists(path)) throw new InvalidPolicyException($"policy file not found: {path}");
        return Parse(File.ReadAllText(path), path);
    }

    /// <param name="wordFile">Reads the word file (tests pass a failing one); by default the embedded file.</param>
    public static RunnerPolicy Parse(string json, string source = "policy", Action? wordFile = null)
    {
        // The word lists are read now, so a broken word file stops the runner at start and not at the first act. The
        // message names the word file (it starts with its name), not the policy file.
        try { (wordFile ?? LanguageWords.EnsureLoaded)(); }
        catch (InvalidOperationException e) { throw new InvalidPolicyException(e.Message); }
        FileShape shape;
        try
        {
            shape = JsonSerializer.Deserialize<FileShape>(json, FileOptions)
                    ?? throw new InvalidPolicyException($"{source}: empty policy");
        }
        catch (JsonException e)
        {
            throw new InvalidPolicyException($"{source}: {e.Message}");
        }

        var apps = new List<AllowedApp>();
        foreach (var a in shape.AllowedApps ?? [])
        {
            if (string.IsNullOrWhiteSpace(a.Exe) || a.Exe.IndexOfAny(['\\', '/']) >= 0)
                throw new InvalidPolicyException($"{source}: allowedApps[].exe must be a file name such as \"App.exe\"");
            if (a.Path is null)
                throw new InvalidPolicyException($"{source}: allowedApps[].path is required (the absolute path of {a.Exe})");
            if (IsUncOrDevice(a.Path) || !System.IO.Path.IsPathFullyQualified(a.Path))
                throw new InvalidPolicyException($"{source}: allowedApps[].path must be an absolute local path (no UNC or device paths)");
            if (!string.Equals(System.IO.Path.GetFileName(a.Path), a.Exe, StringComparison.OrdinalIgnoreCase))
                throw new InvalidPolicyException($"{source}: allowedApps[].path must end in the exe file name");
            if (a.Sha256 is not null && !System.Text.RegularExpressions.Regex.IsMatch(a.Sha256, "^[0-9a-fA-F]{64}$"))
                throw new InvalidPolicyException($"{source}: allowedApps[].sha256 must be 64 hex characters");
            var argLists = (a.AllowedArgs ?? []).Select(l => (IReadOnlyList<string>)(l ?? throw new InvalidPolicyException($"{source}: allowedApps[].allowedArgs must be a list of string lists"))).ToList();
            apps.Add(new AllowedApp(a.Exe, System.IO.Path.GetFullPath(a.Path), a.Sha256?.ToUpperInvariant(), argLists, a.AllowUserWritable ?? false));
        }

        var writes = new List<WriteControl>();
        foreach (var w in shape.WriteControls ?? [])
        {
            if (string.IsNullOrWhiteSpace(w.Exe) || string.IsNullOrEmpty(w.AutomationId))
                throw new InvalidPolicyException($"{source}: writeControls[] needs exe and automationId");
            writes.Add(new WriteControl(w.Exe, w.AutomationId));
        }

        var keys = new List<KeyChord>();
        foreach (var k in shape.GatedKeys ?? [])
        {
            try { keys.Add(KeyChord.Parse(k)); }
            catch (RpcException) { throw new InvalidPolicyException($"{source}: gatedKeys has an invalid key chord \"{k}\""); }
        }

        var max = shape.MaxFileBytes ?? DefaultMaxFileBytes;
        if (max <= 0 || max > MaxFileBytesCeiling) throw new InvalidPolicyException($"{source}: maxFileBytes must be between 1 and {MaxFileBytesCeiling}");

        var helpers = new List<HelperProcess>();
        foreach (var hp in shape.HelperProcesses ?? [])
        {
            if (string.IsNullOrWhiteSpace(hp.Exe) || hp.Exe.IndexOfAny(['\\', '/', '*', '?']) >= 0)
                throw new InvalidPolicyException($"{source}: helperProcesses[].exe must be a file name such as \"msedgewebview2.exe\"");
            if (hp.PathPattern is null)
                throw new InvalidPolicyException($"{source}: helperProcesses[].pathPattern is required (the absolute path of {hp.Exe}, one folder written as *)");
            if (IsUncOrDevice(hp.PathPattern) || !System.IO.Path.IsPathFullyQualified(hp.PathPattern))
                throw new InvalidPolicyException($"{source}: helperProcesses[].pathPattern must be an absolute local path (no UNC or device paths)");
            var full = System.IO.Path.GetFullPath(hp.PathPattern);
            var segments = SplitPath(full);
            if (!string.Equals(segments[^1], hp.Exe, StringComparison.OrdinalIgnoreCase))
                throw new InvalidPolicyException($"{source}: helperProcesses[].pathPattern must end in the exe file name");
            if (segments.Count(x => x == "*") != 1 || segments.Any(x => x != "*" && x.IndexOfAny(['*', '?']) >= 0))
                throw new InvalidPolicyException($"{source}: helperProcesses[].pathPattern must have exactly one folder written as * and no other wildcards");
            helpers.Add(new HelperProcess(hp.Exe, full));
        }

        return new RunnerPolicy
        {
            AllowedApps = apps, WriteControls = writes, GatedKeys = keys, MaxFileBytes = max, HelperProcesses = helpers,
            ClipboardRead = shape.ClipboardRead ?? false,
        };
    }

    /// <summary>True when the full path is one of the allowedApps entries' pinned paths.</summary>
    public bool IsAllowedPath(string? fullPath) =>
        fullPath is not null && AllowedApps.Any(a => string.Equals(a.Path, System.IO.Path.GetFullPath(fullPath), StringComparison.OrdinalIgnoreCase));

    /// <summary>True when the full path matches one of the helperProcesses entries (its exe and its pattern).</summary>
    public bool IsHelperPath(string? fullPath)
    {
        if (fullPath is null || HelperProcesses.Count == 0) return false;
        var full = System.IO.Path.GetFullPath(fullPath);
        var name = System.IO.Path.GetFileName(full);
        return HelperProcesses.Any(h => string.Equals(h.Exe, name, StringComparison.OrdinalIgnoreCase) && h.Matches(full));
    }

    /// <summary>Every place the helper program at the full path comes from, for each helperProcesses entry it matches:
    /// the folders from the one in place of <c>*</c> down to its own, then the program. Only administrators may be able
    /// to change any of them.</summary>
    public IReadOnlyList<string> HelperPlacesOf(string fullPath)
    {
        var full = System.IO.Path.GetFullPath(fullPath);
        var name = System.IO.Path.GetFileName(full);
        return HelperProcesses.Where(h => string.Equals(h.Exe, name, StringComparison.OrdinalIgnoreCase))
            .SelectMany(h => h.PlacesOf(full)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>
    /// Refuses a helper process pattern whose fixed folder someone other than an administrator can change: they could
    /// put their own program in a folder the <c>*</c> matches, and it would count as the run's. Run at start, before
    /// the runner accepts a connection.
    /// </summary>
    /// <param name="nonAdminWriteAccess">Why someone other than an administrator can change a folder (or the folders
    /// above it), or null when only administrators can (IPathSecurity.NonAdminWriteAccess).</param>
    public void CheckHelperFolders(Func<string, string?> nonAdminWriteAccess, string source = "policy")
    {
        foreach (var h in HelperProcesses)
        {
            if (nonAdminWriteAccess(h.Folder) is { } why)
                throw new InvalidPolicyException(
                    $"{source}: the helper process pattern \"{h.PathPattern}\" is refused because {why}; install the helper where " +
                    "only administrators can change files (for WebView2, the machine-wide runtime under Program Files) or remove the pattern");
        }
    }

    public bool IsAllowedExe(string? exeName) =>
        exeName is not null && AllowedApps.Any(a => string.Equals(a.Exe, exeName, StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// The policy entry app.launch may start for the requested exe and arguments, or a policy refusal. The request names
    /// the file name or the entry's exact path; the entry's pinned path is what runs. Several entries may name the same
    /// exe with different paths.
    /// </summary>
    public AllowedApp ResolveLaunch(string requested, IReadOnlyList<string> args)
    {
        var name = System.IO.Path.GetFileName(requested);
        var apps = AllowedApps.Where(a => string.Equals(a.Exe, name, StringComparison.OrdinalIgnoreCase)).ToList();
        if (apps.Count == 0) throw RpcErrors.PolicyRefused($"application \"{name}\" is not in the runner's allowedApps");
        AllowedApp app;
        if (string.Equals(requested, name, StringComparison.Ordinal))
        {
            app = apps[0];
        }
        else
        {
            if (IsUncOrDevice(requested) || !System.IO.Path.IsPathFullyQualified(requested))
                throw RpcErrors.PolicyRefused($"application \"{name}\" must be named by its file name or the absolute local path in the policy");
            var full = System.IO.Path.GetFullPath(requested);
            app = apps.FirstOrDefault(a => string.Equals(a.Path, full, StringComparison.OrdinalIgnoreCase))
                  ?? throw RpcErrors.PolicyRefused($"application \"{name}\" may only be started from the paths the policy names");
        }
        if (args.Count > 0 && !app.AllowedArgs.Any(l => l.SequenceEqual(args, StringComparer.Ordinal)))
            throw RpcErrors.PolicyRefused($"these arguments for \"{name}\" are not in the policy's allowedArgs");
        return app;
    }

    /// <summary>UNC (\\server\share), device (\\.\, \\?\) and forward-slash variants.</summary>
    public static bool IsUncOrDevice(string path) =>
        path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal) ||
        path.StartsWith(@"\/", StringComparison.Ordinal) || path.StartsWith(@"/\", StringComparison.Ordinal);

    /// <summary>Whether the policy lists at least one write control of the app (its exe name, case-insensitive): until it
    /// does, probe mode clicks no control that runs a command.</summary>
    public bool ListsWriteControlsOf(string? exeName) =>
        exeName is not null && WriteControls.Any(w => string.Equals(w.Exe, exeName, StringComparison.OrdinalIgnoreCase));

    public bool IsWriteControl(string? exeName, string automationId) =>
        exeName is not null && automationId.Length > 0 && WriteControls.Any(w =>
            string.Equals(w.Exe, exeName, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(w.AutomationId, automationId, StringComparison.Ordinal));

    /// <summary>A gated chord also gates the same key with extra modifiers (apps often ignore them: Ctrl+Shift+S often
    /// still saves).</summary>
    public bool IsGatedKey(KeyChord chord) => GatedKeys.Any(g =>
        g.Key == chord.Key && (!g.Ctrl || chord.Ctrl) && (!g.Alt || chord.Alt) && (!g.Shift || chord.Shift) && (!g.Win || chord.Win));
}
