// The MSI's custom actions (Rpa.wxs). The first is immediate, so it runs as the account that started the install:
//   ReadSecretFiles  reads the enrollment token, the proxy's user name and password and the bot user's password from
//                   the files ENROLLMENT_TOKEN_FILE, PROXY_CREDENTIAL_FILE and BOTPASSWORD_FILE name, once each, and
//                   sets the hidden private properties RpaEnrollmentToken, RpaProxyUser, RpaProxyPassword and
//                   RpaBotPassword to them (below).
// The other two are deferred and not impersonated, so they run as SYSTEM:
//   RunInstaller    runs Install-Rpa.ps1 -FromMsi from the package the MSI copied, and writes the MSI's properties to
//                   its input;
//   RunUninstaller  runs Uninstall-Rpa.ps1 from there (msiexec /x; not during an upgrade).
// The deferred ones read their CustomActionData: PACKAGE=<the package folder>, and for the installer ;CONTROL_URL=... up
// to the end, the properties as Read-RpaMsiInput (RpaInstall.Plan.ps1) reads them. That text, with the hidden ones in it (the
// enrollment token, the proxy, its user name and password, the bot user's password), goes to the script's input as
// UTF-8 and nowhere else: not on the command line of Windows PowerShell, not into a file, the registry or the MSI log.
// What the script prints goes into the MSI log, line by line, with any copy of a hidden value replaced by <hidden>
// (the scripts print none; this is a second guard). The
// action fails, and so the MSI rolls back with 1603, when the script ends with another exit code than 0.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;
using WixToolset.Dtf.WindowsInstaller;

namespace Rpa.Msi
{
  public static class RpaMsiActions
  {
    const string PackageName = "PACKAGE=";
    // Where the hidden properties start in the installer's part of the data, in their order (MsiHiddenProperties in
    // RpaInstall.Plan.ps1); each runs up to the next, the bot user's password to the end.
    static readonly string[] HiddenNames = { ";RpaEnrollmentToken=", ";PROXY=", ";RpaProxyUser=", ";RpaProxyPassword=", ";RpaBotPassword=" };
    // A value this short is not looked for in the output: replacing it there would garble every line.
    const int HiddenMinimum = 6;
    // The limit of Install-Rpa.ps1 -EnrollmentTokenFile and -ProxyCredentialFile (Read-RpaEnrollmentTokenFile and
    // Read-RpaProxyCredentialFile in RpaInstall.Plan.ps1), in bytes, for each of the files below.
    const int SecretFileLimit = 4096;

    // A file that holds a secret: the public property that names it, what the messages call what it holds, the private
    // properties it sets (in their order), the refusal for a file longer than that, how its text becomes their values
    // (each refusal a SecretFileException), and what an upgrade keeps when the file is not there.
    sealed class SecretFile
    {
      public readonly string Property;
      public readonly string What;
      public readonly string[] Sets;
      public readonly string TooLong;
      public readonly Func<string, string[]> Parse;
      public readonly string Kept;

      public SecretFile(string property, string what, string[] sets, string tooLong, Func<string, string[]> parse, string kept)
      {
        Property = property;
        What = what;
        Sets = sets;
        TooLong = tooLong;
        Parse = parse;
        Kept = kept;
      }
    }

    // The three files, in the order ReadSecretFiles reads them. The texts are those of Install-Rpa.ps1
    // -EnrollmentTokenFile and -ProxyCredentialFile (a test compares them).
    static readonly SecretFile[] SecretFiles =
    {
      new SecretFile("ENROLLMENT_TOKEN_FILE", "the enrollment token", new[] { "RpaEnrollmentToken" },
        "The file is longer than an enrollment token: put only the token in it.", ParseToken, "keeps the enrollment and needs no token."),
      new SecretFile("PROXY_CREDENTIAL_FILE", "the proxy's credentials", new[] { "RpaProxyUser", "RpaProxyPassword" },
        "The file is longer than a user name and a password: put only those in it, one line each.", ParseProxyCredential, "keeps the route to RPA Control and needs no proxy credentials."),
      new SecretFile("BOTPASSWORD_FILE", "the bot user's password", new[] { "RpaBotPassword" },
        "The file is longer than a password: put only the password in it.", ParseBotPassword, "keeps the password stored for the bot user."),
    };

    // The public properties that once took these secrets on the command line: each name, the property of the file that
    // takes the secret instead, and what goes into that file. The MSI declares them hidden only so that no log shows a
    // value given to one, and this action stops the install when one is given.
    static readonly string[][] Refused =
    {
      new[] { "ENROLLMENT_TOKEN", "ENROLLMENT_TOKEN_FILE", "the enrollment token" },
      new[] { "PROXYUSER", "PROXY_CREDENTIAL_FILE", "the proxy's user name and password" },
      new[] { "PROXYPASSWORD", "PROXY_CREDENTIAL_FILE", "the proxy's user name and password" },
      new[] { "BOTPASSWORD", "BOTPASSWORD_FILE", "the bot user's password" },
    };

    // ENROLLMENT_TOKEN_FILE, PROXY_CREDENTIAL_FILE and BOTPASSWORD_FILE: each the full path of a file on a local drive
    // that holds the secret and nothing else. Scheduled on every first install and upgrade, before the actions that build
    // RunInstaller's data. Immediate, so it runs as the account that started the install (SYSTEM for a management tool,
    // the administrator at an elevated prompt) and reads only a file that account can read. First it empties the
    // private properties it sets, so that nothing but these files gives them a value, and it stops the install when one
    // of the properties in Refused is given: the MSI takes no secret on its command line. Then it reads each file that
    // is given as Install-Rpa.ps1 -EnrollmentTokenFile does: at most 4096 bytes, from a file only administrators can
    // change (as Get-RpaFilePlaceProblem), without following a link, and in the form the file's Parse takes. It sets
    // the file's private properties, which reach the installer in the hidden RpaInstall, on the installer's input. It
    // does not delete the files. It fails, and the install stops with 1603, when a file cannot be used; the MSI log
    // names the property and the path, never what the file holds. An upgrade keeps the enrollment, its route and the
    // stored password: there a file that is not there is no error.
    [CustomAction]
    public static ActionResult ReadSecretFiles(Session session)
    {
      try
      {
        foreach (SecretFile file in SecretFiles)
        {
          foreach (string name in file.Sets) session[name] = "";
        }
        bool refused = false;
        foreach (string[] old in Refused)
        {
          if (string.IsNullOrEmpty(session[old[0]])) continue;
          session.Log("RPA: The MSI takes no secret as a property: give " + old[2] + " in a file, " + old[1] + "=<full path>, not " + old[0] + ".");
          refused = true;
        }
        if (refused)
        {
          session.Log("RPA: Nothing was changed.");
          return ActionResult.Failure;
        }
        bool upgrade = !string.IsNullOrEmpty(session["WIX_UPGRADE_DETECTED"]);
        foreach (SecretFile file in SecretFiles)
        {
          string path = session[file.Property] ?? "";
          if (path.Length == 0) continue;
          string[]? values;
          try { values = ReadSecretFile(path, upgrade, file); }
          catch (SecretFileException problem)
          {
            session.Log("RPA: " + char.ToUpperInvariant(file.What[0]) + file.What.Substring(1) + " could not be read from " + file.Property + " " + path + ": " + problem.Message);
            session.Log("RPA: Nothing was changed.");
            return ActionResult.Failure;
          }
          if (values == null)
          {
            session.Log("RPA: " + file.Property + " " + path + " is not there. This is an upgrade, which " + file.Kept);
            continue;
          }
          for (int i = 0; i < file.Sets.Length; i++)
          {
            string name = file.Sets[i];
            session[name] = values[i];
          }
          Array.Clear(values, 0, values.Length);
          session.Log("RPA: Read " + file.What + " from " + file.Property + " " + path + ". The MSI does not delete the file: remove it after the install.");
        }
        return ActionResult.Success;
      }
      catch (Exception error)
      {
        // The type only: no message of an unexpected error can hold what a file holds.
        session.Log("RPA: The files of ENROLLMENT_TOKEN_FILE, PROXY_CREDENTIAL_FILE and BOTPASSWORD_FILE could not be read: " + error.GetType().Name + ".");
        return ActionResult.Failure;
      }
    }

    sealed class SecretFileException : Exception
    {
      public SecretFileException(string message) : base(message) { }
    }

    // The enrollment token: the file's one line, without the spaces around it.
    static string[] ParseToken(string text)
    {
      text = text.Trim();
      if (text.Length == 0) throw new SecretFileException("The file is empty: put the enrollment token RPA Control made in it.");
      if (text.IndexOfAny(new[] { '\r', '\n' }) >= 0) throw new SecretFileException("The file holds more than one line: put only the enrollment token in it.");
      return new[] { text };
    }

    // The proxy's user name on the first line (without the spaces around it) and its password on the second, as
    // Read-RpaProxyCredentialFile takes them: line breaks at the end are left out, and there must be exactly two lines.
    static string[] ParseProxyCredential(string text)
    {
      string[] lines = text.TrimEnd('\r', '\n').Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
      if (lines.Length != 2 || lines[0].Trim().Length == 0 || lines[1].Length == 0)
      {
        Array.Clear(lines, 0, lines.Length);
        throw new SecretFileException("The file does not hold the user name on its first line and the password on its second, and nothing else.");
      }
      return new[] { lines[0].Trim(), lines[1] };
    }

    // The bot user's password: the file's one line as it is (a password can start or end with a space), without the line
    // break at its end.
    static string[] ParseBotPassword(string text)
    {
      text = text.TrimEnd('\r', '\n');
      if (text.Trim().Length == 0) throw new SecretFileException("The file is empty: put the password of the bot user in it.");
      if (text.IndexOfAny(new[] { '\r', '\n' }) >= 0) throw new SecretFileException("The file holds more than one line: put only the password in it.");
      return new[] { text };
    }

    // The values in the file at -given, as -file's Parse makes them, or null for no such file during an upgrade. Each
    // refusal is a SecretFileException whose message says why, without anything the file holds.
    static string[]? ReadSecretFile(string given, bool upgrade, SecretFile file)
    {
      string path = FullLocalPath(given);
      using (SafeFileHandle handle = CreateFile(path, GenericRead, FileShareRead, IntPtr.Zero, OpenExisting, FlagOpenReparsePoint, IntPtr.Zero))
      {
        if (handle.IsInvalid)
        {
          int error = Marshal.GetLastWin32Error();
          if (error == ErrorFileNotFound || error == ErrorPathNotFound)
          {
            if (upgrade) return null;
            throw new SecretFileException("There is no such file.");
          }
          if (error == ErrorAccessDenied && Directory.Exists(path)) throw new SecretFileException("It is a folder, not a file.");
          if (error == ErrorAccessDenied) throw new SecretFileException("The account that runs the install cannot read it.");
          throw new SecretFileException("Windows could not open it (error " + error + ").");
        }
        // A regular file: not a device, a pipe, a folder or a link (the link itself was opened, not what it points to).
        // BY_HANDLE_FILE_INFORMATION as 13 numbers: [0] the attributes, [8] and [9] the size, high and low.
        uint[] information = new uint[13];
        if (GetFileType(handle) != FileTypeDisk || !GetFileInformationByHandle(handle, information) ||
            (information[0] & (AttributeDirectory | AttributeReparsePoint)) != 0)
        {
          throw new SecretFileException("It is not a regular file.");
        }
        using (var stream = new System.IO.FileStream(handle, System.IO.FileAccess.Read))
        {
          string? place = PlaceProblem(path, stream.GetAccessControl());
          if (place != null) throw new SecretFileException(place);
          if ((((long)information[8] << 32) | information[9]) > SecretFileLimit) throw new SecretFileException(file.TooLong);
          byte[] bytes = new byte[SecretFileLimit + 1];
          try
          {
            int count = 0;
            int read;
            while (count < bytes.Length && (read = stream.Read(bytes, count, bytes.Length - count)) > 0) count += read;
            if (count > SecretFileLimit) throw new SecretFileException(file.TooLong);
            // As [IO.File]::ReadAllText: UTF-8 unless a byte order mark says otherwise.
            string text;
            using (var reader = new System.IO.StreamReader(new System.IO.MemoryStream(bytes, 0, count), new UTF8Encoding(false), true)) text = reader.ReadToEnd();
            return file.Parse(text);
          }
          finally { Array.Clear(bytes, 0, bytes.Length); }
        }
      }
    }

    // -given as a full path on a local fixed drive (X:\...), or a refusal: no relative path, no network or device path,
    // no named stream.
    static string FullLocalPath(string given)
    {
      const string notLocal = "It is not the full path of a file on a local drive.";
      char drive = given.Length > 0 ? char.ToUpperInvariant(given[0]) : ' ';
      if (given.Length < 4 || drive < 'A' || drive > 'Z' || given[1] != ':' || given[2] != '\\' || given.IndexOf(':', 2) >= 0) throw new SecretFileException(notLocal);
      string full;
      System.IO.DriveType type;
      try
      {
        full = Path.GetFullPath(given);
        type = new System.IO.DriveInfo(Path.GetPathRoot(full) ?? "").DriveType;
      }
      catch (Exception) { throw new SecretFileException(notLocal); }
      if (type != System.IO.DriveType.Fixed) throw new SecretFileException(notLocal);
      return full;
    }

    // Why the file at -path (its rules in -file, read through its handle) could be one someone other than an
    // administrator put or changed there, as Get-RpaFilePlaceProblem (RpaInstall.Plan.ps1) says it for Install-Rpa.ps1:
    // its owner, or an allow rule on it that lets write, delete or re-permission it, is an account other than
    // Administrators, SYSTEM, TrustedInstaller, a member of Administrators or this account when it is an administrator;
    // or the same holds for a folder it is in, up to the drive, with the rights to delete, rename or re-permission what
    // is in that folder. A folder on the way that is a link, and permissions that cannot be read, are reasons too. Null
    // when there is none.
    static string? PlaceProblem(string path, FileSecurity file)
    {
      HashSet<string> trusted = TrustedAccounts();
      string? problem = RulesProblem(path, file, FileChangeRights, trusted);
      string? folder = Path.GetDirectoryName(path);
      while (problem == null && folder != null && folder.Length > 0)
      {
        try
        {
          if ((File.GetAttributes(folder) & System.IO.FileAttributes.ReparsePoint) != 0) problem = folder + " is a link";
          else problem = RulesProblem(folder, Directory.GetAccessControl(folder, AccessControlSections.Owner | AccessControlSections.Access), FolderChangeRights, trusted);
        }
        catch (Exception) { problem = "the permissions of " + folder + " cannot be read"; }
        folder = Path.GetDirectoryName(folder);
      }
      if (problem == null) return null;
      return problem + ". Put the file in a folder on this machine that only administrators can change, and run this again.";
    }

    // Write data, append data, delete, change the rules, take ownership, all.
    const int FileChangeRights = 0x2 | 0x4 | 0x10000 | 0x40000 | 0x80000 | 0x10000000;
    // For a folder: delete what is in it, delete, change the rules, take ownership, all.
    const int FolderChangeRights = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000;

    static string? RulesProblem(string place, FileSystemSecurity security, int rights, HashSet<string> trusted)
    {
      var owner = security.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
      if (owner == null) return "the owner of " + place + " cannot be read";
      if (!trusted.Contains(owner.Value)) return AccountName(owner) + " owns " + place;
      foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
      {
        if (rule.AccessControlType != AccessControlType.Allow || ((int)rule.FileSystemRights & rights) == 0) continue;
        if ((rule.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
        var who = rule.IdentityReference as SecurityIdentifier;
        if (who == null || !trusted.Contains(who.Value)) return AccountName(who) + " can change or replace " + place;
      }
      return null;
    }

    static string AccountName(SecurityIdentifier? account)
    {
      if (account == null) return "an account";
      try { return account.Translate(typeof(NTAccount)).Value; } catch (Exception) { return account.Value; }
    }

    // Administrators, SYSTEM, TrustedInstaller, the members of Administrators, and this account when it is an
    // administrator.
    static HashSet<string> TrustedAccounts()
    {
      var trusted = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { AdministratorsSid, "S-1-5-18", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" };
      try
      {
        // The group by its name in this Windows' language, as the call takes a name.
        string group = new SecurityIdentifier(AdministratorsSid).Translate(typeof(NTAccount)).Value;
        group = group.Substring(group.IndexOf('\\') + 1);
        IntPtr buffer;
        int read;
        int total;
        int status = NetLocalGroupGetMembers(null, group, 0, out buffer, -1, out read, out total, IntPtr.Zero);
        try
        {
          // LOCALGROUP_MEMBERS_INFO_0: one pointer to a SID per member.
          if (status == 0) for (int i = 0; i < read; i++) trusted.Add(new SecurityIdentifier(Marshal.ReadIntPtr(buffer, i * IntPtr.Size)).Value);
        }
        finally { if (buffer != IntPtr.Zero) NetApiBufferFree(buffer); }
      }
      catch (Exception) { }
      using (WindowsIdentity me = WindowsIdentity.GetCurrent())
      {
        if (me.User != null && new WindowsPrincipal(me).IsInRole(WindowsBuiltInRole.Administrator)) trusted.Add(me.User.Value);
      }
      return trusted;
    }

    [CustomAction]
    public static ActionResult RunInstaller(Session session)
    {
      return Run(session, "Install-Rpa.ps1", "-FromMsi", true);
    }

    [CustomAction]
    public static ActionResult RunUninstaller(Session session)
    {
      return Run(session, "Uninstall-Rpa.ps1", "", false);
    }

    static ActionResult Run(Session session, string scriptName, string switches, bool withInput)
    {
      try
      {
        string data = session["CustomActionData"] ?? "";
        if (!data.StartsWith(PackageName, StringComparison.Ordinal))
        {
          session.Log("RPA: the custom action got no package folder.");
          return ActionResult.Failure;
        }
        int end = data.IndexOf(';');
        string package = end < 0 ? data.Substring(PackageName.Length) : data.Substring(PackageName.Length, end - PackageName.Length);
        string text = withInput && end >= 0 ? data.Substring(end + 1) : "";
        data = "";
        string script = Path.Combine(package, scriptName);
        if (!File.Exists(script))
        {
          session.Log("RPA: " + script + " is not there.");
          return ActionResult.Failure;
        }
        return Start(session, script, switches, text, Secrets(text));
      }
      catch (Exception error)
      {
        session.Log("RPA: the custom action failed: " + error.GetType().Name + ": " + error.Message);
        return ActionResult.Failure;
      }
    }

    // The values of the hidden properties in -text, for the output guard; none when one of their names is missing.
    static List<string> Secrets(string text)
    {
      var found = new List<string>();
      int at = text.IndexOf(HiddenNames[0], StringComparison.Ordinal);
      for (int i = 0; i < HiddenNames.Length; i++)
      {
        if (at < 0) return new List<string>();
        int start = at + HiddenNames[i].Length;
        int end = i + 1 < HiddenNames.Length ? text.IndexOf(HiddenNames[i + 1], start, StringComparison.Ordinal) : text.Length;
        if (end < 0) return new List<string>();
        found.Add(text.Substring(start, end - start));
        at = end;
      }
      found.RemoveAll(value => value.Length < HiddenMinimum);
      return found;
    }

    static ActionResult Start(Session session, string script, string switches, string text, List<string> secrets)
    {
      var start = new ProcessStartInfo();
      start.FileName = WindowsPowerShell();
      start.Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" " + switches;
      start.WorkingDirectory = Path.GetDirectoryName(script);
      start.UseShellExecute = false;
      start.CreateNoWindow = true;
      start.RedirectStandardInput = true;
      start.RedirectStandardOutput = true;
      start.RedirectStandardError = true;
      // Windows PowerShell writes to a pipe in the OEM code page.
      Encoding oem = Encoding.GetEncoding((int)GetOEMCP());
      start.StandardOutputEncoding = oem;
      start.StandardErrorEncoding = oem;

      var lines = new ConcurrentQueue<string>();
      using (var process = new Process())
      {
        process.StartInfo = start;
        process.OutputDataReceived += (sender, line) => { if (line.Data != null) lines.Enqueue(line.Data); };
        process.ErrorDataReceived += (sender, line) => { if (line.Data != null) lines.Enqueue(line.Data); };
        session.Log("RPA: running " + Path.GetFileName(script) + " " + switches);
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        // Straight to the input stream as UTF-8 without a byte order mark, then closed: the script reads to the end.
        byte[] bytes = new UTF8Encoding(false).GetBytes(text);
        try
        {
          Stream input = process.StandardInput.BaseStream;
          input.Write(bytes, 0, bytes.Length);
          input.Flush();
        }
        catch (IOException) { }
        finally
        {
          Array.Clear(bytes, 0, bytes.Length);
          try { process.StandardInput.Close(); } catch (IOException) { }
        }
        // The session is used from this thread only: the lines wait in the queue until here.
        while (!process.WaitForExit(250)) Drain(session, lines, secrets);
        process.WaitForExit();
        Drain(session, lines, secrets);
        int code = process.ExitCode;
        session.Log("RPA: " + Path.GetFileName(script) + " ended with exit code " + code + ".");
        return code == 0 ? ActionResult.Success : ActionResult.Failure;
      }
    }

    static void Drain(Session session, ConcurrentQueue<string> lines, List<string> secrets)
    {
      while (lines.TryDequeue(out string line))
      {
        foreach (string secret in secrets) line = line.Replace(secret, "<hidden>");
        session.Log("RPA: " + line);
      }
    }

    // The 64-bit Windows PowerShell: through Sysnative when this host runs as a 32-bit process.
    static string WindowsPowerShell()
    {
      string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
      string system = Environment.Is64BitOperatingSystem && !Environment.Is64BitProcess ? "Sysnative" : "System32";
      return Path.Combine(Path.Combine(windows, system), "WindowsPowerShell\\v1.0\\powershell.exe");
    }

    [DllImport("kernel32.dll")]
    static extern uint GetOEMCP();

    const string AdministratorsSid = "S-1-5-32-544";
    const uint GenericRead = 0x80000000;
    const uint FileShareRead = 0x1;
    const uint OpenExisting = 3;
    const uint FlagOpenReparsePoint = 0x00200000;
    const uint FileTypeDisk = 1;
    const uint AttributeDirectory = 0x10;
    const uint AttributeReparsePoint = 0x400;
    const int ErrorFileNotFound = 2;
    const int ErrorPathNotFound = 3;
    const int ErrorAccessDenied = 5;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll")]
    static extern uint GetFileType(SafeFileHandle handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle, [Out] uint[] information);

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    static extern int NetLocalGroupGetMembers(string? server, string group, int level, out IntPtr buffer, int maximum, out int read, out int total, IntPtr resume);

    [DllImport("netapi32.dll")]
    static extern int NetApiBufferFree(IntPtr buffer);
  }
}
