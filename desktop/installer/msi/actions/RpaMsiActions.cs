// The MSI's custom actions (Rpa.wxs). The first is immediate, so it runs as the account that started the install:
//   ReadEnrollmentTokenFile  reads the enrollment token from the file ENROLLMENT_TOKEN_FILE names, once, and sets the
//                   hidden ENROLLMENT_TOKEN to it (below).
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
    static readonly string[] HiddenNames = { ";ENROLLMENT_TOKEN=", ";PROXY=", ";PROXYUSER=", ";PROXYPASSWORD=", ";BOTPASSWORD=" };
    // A value this short is not looked for in the output: replacing it there would garble every line.
    const int HiddenMinimum = 6;
    // The limit of Install-Rpa.ps1 -EnrollmentTokenFile (Read-RpaEnrollmentTokenFile in RpaInstall.Plan.ps1), in bytes.
    const int TokenFileLimit = 4096;

    // ENROLLMENT_TOKEN_FILE: the full path of a file on a local drive that holds the enrollment token and nothing else.
    // Scheduled on a first install and an upgrade when the property is given, before the actions that build
    // RunInstaller's data. Immediate, so it runs as the account that started the install (SYSTEM for a management tool,
    // the administrator at an elevated prompt) and reads only a file that account can read. It reads the file as
    // Install-Rpa.ps1 -EnrollmentTokenFile does: at most 4096 bytes, its one line without the spaces around it, from a
    // file only administrators can change (as Get-RpaFilePlaceProblem), and it does not follow a link. It sets the
    // hidden ENROLLMENT_TOKEN to the token, which then reaches the installer as a token given as that property does: in
    // the hidden RpaInstall, on the installer's input. It does not delete the file. It fails, and the install stops with
    // 1603, when ENROLLMENT_TOKEN is given too or the file cannot be used; the MSI log names the property and the path,
    // never what the file holds. An upgrade keeps the enrollment and needs no token: there a file that is not there
    // is no error.
    [CustomAction]
    public static ActionResult ReadEnrollmentTokenFile(Session session)
    {
      try
      {
        string path = session["ENROLLMENT_TOKEN_FILE"] ?? "";
        if (!string.IsNullOrEmpty(session["ENROLLMENT_TOKEN"]))
        {
          session.Log("RPA: Give the enrollment token one way: ENROLLMENT_TOKEN_FILE or ENROLLMENT_TOKEN, not both.");
          session.Log("RPA: Nothing was changed.");
          return ActionResult.Failure;
        }
        bool upgrade = !string.IsNullOrEmpty(session["WIX_UPGRADE_DETECTED"]);
        string? token;
        try { token = ReadTokenFile(path, upgrade); }
        catch (TokenFileException problem)
        {
          session.Log("RPA: The enrollment token could not be read from ENROLLMENT_TOKEN_FILE " + path + ": " + problem.Message);
          session.Log("RPA: Nothing was changed.");
          return ActionResult.Failure;
        }
        if (token == null)
        {
          session.Log("RPA: ENROLLMENT_TOKEN_FILE " + path + " is not there. This is an upgrade, which keeps the enrollment and needs no token.");
          return ActionResult.Success;
        }
        session["ENROLLMENT_TOKEN"] = token;
        token = null;
        session.Log("RPA: Read the enrollment token from ENROLLMENT_TOKEN_FILE " + path + ". The MSI does not delete the file: remove it after the install.");
        return ActionResult.Success;
      }
      catch (Exception error)
      {
        // The type only: no message of an unexpected error can hold what the file holds.
        session.Log("RPA: ENROLLMENT_TOKEN_FILE could not be read: " + error.GetType().Name + ".");
        return ActionResult.Failure;
      }
    }

    sealed class TokenFileException : Exception
    {
      public TokenFileException(string message) : base(message) { }
    }

    // The token in the file at -given, or null for no such file during an upgrade. Each refusal is a TokenFileException
    // whose message says why, without anything the file holds.
    static string? ReadTokenFile(string given, bool upgrade)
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
            throw new TokenFileException("There is no such file.");
          }
          if (error == ErrorAccessDenied && Directory.Exists(path)) throw new TokenFileException("It is a folder, not a file.");
          if (error == ErrorAccessDenied) throw new TokenFileException("The account that runs the install cannot read it.");
          throw new TokenFileException("Windows could not open it (error " + error + ").");
        }
        // A regular file: not a device, a pipe, a folder or a link (the link itself was opened, not what it points to).
        // BY_HANDLE_FILE_INFORMATION as 13 numbers: [0] the attributes, [8] and [9] the size, high and low.
        uint[] information = new uint[13];
        if (GetFileType(handle) != FileTypeDisk || !GetFileInformationByHandle(handle, information) ||
            (information[0] & (AttributeDirectory | AttributeReparsePoint)) != 0)
        {
          throw new TokenFileException("It is not a regular file.");
        }
        using (var stream = new System.IO.FileStream(handle, System.IO.FileAccess.Read))
        {
          string? place = PlaceProblem(path, stream.GetAccessControl());
          if (place != null) throw new TokenFileException(place);
          const string longer = "The file is longer than an enrollment token: put only the token in it.";
          if ((((long)information[8] << 32) | information[9]) > TokenFileLimit) throw new TokenFileException(longer);
          byte[] bytes = new byte[TokenFileLimit + 1];
          try
          {
            int count = 0;
            int read;
            while (count < bytes.Length && (read = stream.Read(bytes, count, bytes.Length - count)) > 0) count += read;
            if (count > TokenFileLimit) throw new TokenFileException(longer);
            // As [IO.File]::ReadAllText: UTF-8 unless a byte order mark says otherwise.
            string text;
            using (var reader = new System.IO.StreamReader(new System.IO.MemoryStream(bytes, 0, count), new UTF8Encoding(false), true)) text = reader.ReadToEnd();
            text = text.Trim();
            if (text.Length == 0) throw new TokenFileException("The file is empty: put the enrollment token RPA Control made in it.");
            if (text.IndexOfAny(new[] { '\r', '\n' }) >= 0) throw new TokenFileException("The file holds more than one line: put only the enrollment token in it.");
            return text;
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
      if (given.Length < 4 || drive < 'A' || drive > 'Z' || given[1] != ':' || given[2] != '\\' || given.IndexOf(':', 2) >= 0) throw new TokenFileException(notLocal);
      string full;
      System.IO.DriveType type;
      try
      {
        full = Path.GetFullPath(given);
        type = new System.IO.DriveInfo(Path.GetPathRoot(full) ?? "").DriveType;
      }
      catch (Exception) { throw new TokenFileException(notLocal); }
      if (type != System.IO.DriveType.Fixed) throw new TokenFileException(notLocal);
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
