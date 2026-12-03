// The MSI's two custom actions (Rpa.wxs), deferred and not impersonated, so they run as SYSTEM:
//   RunInstaller    runs Install-Rpa.ps1 -FromMsi from the package the MSI copied, and writes the MSI's properties to
//                   its input;
//   RunUninstaller  runs Uninstall-Rpa.ps1 from there (msiexec /x; not during an upgrade).
// Each reads its CustomActionData: PACKAGE=<the package folder>, and for the installer ;CONTROL_URL=... up to the end,
// the properties as Read-RpaMsiInput (RpaInstall.Plan.ps1) reads them. That text, with the hidden ones in it (the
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
using System.Text;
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
  }
}
