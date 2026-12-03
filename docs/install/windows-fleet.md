# Installing RPA on many Windows machines (the MSI)

This page is for the administrator who installs RPA on many Windows machines with a management tool: Microsoft Intune,
Configuration Manager, or a script that runs `msiexec` as SYSTEM. The MSI makes each machine dial out to RPA Control
and enrolls it there, with no question asked and no `YES` typed. For one machine by hand, and for what the install
changes, read [Installing RPA on a Windows machine](windows.md); RPA Control's side is
[Desktop bots through RPA Control](rpa-control.md).

What the MSI does:
- It copies the package (what `rpa-windows-x64.zip` holds) to `C:\Program Files\RPA package\msi`.
- As its last step, as SYSTEM, it runs the installer of that package, which installs RPA unattended (no browser, no
  inbound firewall rule), creates the bot user, and enrolls the machine with RPA Control
  ([section 3 of the Windows guide](windows.md#3-what-the-install-changes) lists every change).
- When that step fails (RPA Control refuses the token, for example), the installer undoes what it changed, Windows
  Installer removes the package files, and `msiexec` ends with 1603. Nothing is left that stops the same command from
  running again.

The machines need what [section 1 of the Windows guide](windows.md#1-before-you-start) lists for an install through
RPA Control: 64-bit Windows Server 2019 or later, RPA Control's `https://` address reachable, and its certificate
trusted.

## 1. The install command

```
msiexec /i rpa-windows-x64.msi /qn /norestart /l*v C:\Windows\Temp\rpa-msi.log CONTROL_URL=https://rpa.example.com ENROLLMENT_TOKEN=<token>
```

`/qn` installs with no window, `/l*v` writes a full log. Exit code **0** is done, **3010** is done with a restart
pending, anything else failed: the log says why, in the lines that start with `RPA:` (the installer's own output).

The properties:

| Property | Value |
|---|---|
| `CONTROL_URL` | RPA Control's `https://` address. Needed for a first install. |
| `ENROLLMENT_TOKEN` | The enrollment token (`rpa_et_…`, section 4). Needed for a first install. Hidden: no MSI log shows it. |
| `MACHINENAME` | The name the machine enrolls under. Default: the computer's name. |
| `BOTUSER` | The bot user. Default `rpa-runner`, which the install creates. An upgrade keeps the user of the install. |
| `BOTPASSWORD` | The password of an existing local `BOTUSER`. Hidden. Leave it out for a user the install creates. |
| `SIGNINMODE` | `unattended`, the default. A machine that dials out runs unattended, so `autosignin` and `signedin` are refused. |
| `WITHBROWSER` | `0`, the default. A machine that dials out has no browser, so `1` is refused. |

The installer refuses any other value, with the reason in the log, and changes nothing. The MSI has no property for a
proxy or for RPA Control's certificate authority (section 7). Settings change only through a new install or an
upgrade with the properties: a repair (`msiexec /f`) changes nothing and runs no installer.

**Hidden** properties: Windows Installer writes `**********` in their place in every log line, the command line it
logs included, and keeps them out of the registry. The MSI hands them to the installer on its input, never on a
command line. What it cannot hide is the `msiexec` command line itself: section 4.

**The version.** Programs and Features shows the name `RPA Runner <version>` and the MSI's version. A release `X.Y.Z`
is MSI version `X.Y.Z`; a pre-release `X.Y.0-beta.N` comes before it, as `X.(Y-1).(9000+N)`: `0.3.0-beta.2` is
`0.2.9002`, and `0.3.0` is `0.3.0`. Use that number wherever a tool compares versions.

## 2. Intune: a Win32 app

1. Wrap the MSI: `IntuneWinAppUtil.exe -c <folder with the MSI> -s rpa-windows-x64.msi -o <output folder>`.
2. **Apps → Windows → Add → Windows app (Win32)**, upload the `.intunewin`. Intune reads the MSI and fills in the
   name, the product code and the commands.
3. **Program**:
   - Install command: the line of section 1, without `/l*v` and its path if you want Intune's own log only.
   - Uninstall command: `msiexec /x {<product code>} /qn /norestart` (Intune fills it in).
   - Install behavior: **System**. Device restart behavior: **Determine behavior based on return codes**.
   - Return codes: keep the defaults (0 success, 1707 success, 3010 soft reboot, 1641 hard reboot, 1618 retry).
4. **Requirements**: 64-bit, Windows Server or the Windows versions your machines run.
5. **Detection rule**: **Manually configure detection rules → MSI**, the product code Intune filled in, with
   **MSI product version check: Yes**, **Greater than or equal to**, and the MSI version of section 1 (for
   `0.3.0-beta.2`, `0.2.9002`). Each build has its own product code, so each version is its own app (section 6).
6. Assign it to a device group, as **Required**.

## 3. Configuration Manager: an application

1. **Software Library → Applications → Create Application**, type **Windows Installer (\*.msi file)**, the MSI on
   your content share. The wizard reads the product code and makes the detection method from it.
2. **Installation program**: the line of section 1. **Uninstall program**: `msiexec /x {<product code>} /qn /norestart`.
3. **Installation behavior**: **Install for system**. **Logon requirement**: **Whether or not a user is logged on**.
4. **Return codes**: the defaults (0 success, 3010 soft reboot, 1603 failure) fit.
5. Distribute the content and deploy the application to a device collection as **Required**.

## 4. Enrollment tokens

RPA Control makes a token with `control token --pool <pool> [--uses <n>] [--hours <h>]`
([step 5 of its guide](rpa-control.md#5-make-an-enrollment-token)): one token per command, for one pool, at most 500
machines and 168 hours. It has no command that makes one token per machine in bulk, and a management tool pushes one
command line to a whole group. So a rollout uses one token for many machines:

1. Turn approval on in RPA Control: `RPA_CONTROL_APPROVE_NEW_MACHINES=1`. Each machine that enrolls then waits as
   `pending` until you approve it, so a copied token enrolls nothing on its own.
2. Make one token for the rollout, with `--uses` the number of machines and `--hours` the time the rollout takes.
3. Push the MSI with that token. Approve the machines you expect: `control machines` lists them,
   `control approve <name>` approves one.
4. When the rollout is done, end the token: `control token list` shows its id, `control token revoke <id>` ends it.

The token is on the command line: the management tool shows it in its console to whoever can read the app, may write
it in its logs on each machine (the Intune Management Extension's logs, Configuration Manager's `AppEnforce.log`), and
Windows records it with each process start where process auditing logs command lines. The MSI's own log does not show
it. Treat the token as used once the rollout starts: keep it short-lived, approval on, and end it afterwards.

## 5. Enroll at first boot, never image an enrolled machine

An enrolled machine holds its identity: `connection.json` in `C:\ProgramData\RPA Runner` and a machine key in the
Windows key store. Every copy of an image made from it would claim to be that one machine. Build the image without
RPA, and install the MSI on each machine after its first boot (an Intune or Configuration Manager deployment, or a
task that runs once at startup), so that each machine enrolls with a key of its own.

## 6. Upgrade

Push the MSI of the new version with the same command line. Windows Installer replaces the version installed (the MSI
keeps the same upgrade code across versions), and the installer upgrades RPA in place: the enrollment, the machine
key, the bot user and the data stay, and the token, `CONTROL_URL` and `MACHINENAME` are not used (the log says so).
An older MSI than the one installed is refused.

In Intune, add the new version as a new Win32 app with its own detection rule, and set **Supersedence** to the old one
with **Uninstall previous version: No**. In Configuration Manager, add a supersedence relationship on the new
application, without **Uninstall**. An uninstall first would remove the programs and run the next install as a first
install.

A machine installed with `Get-Rpa.ps1` that dials out to RPA Control upgrades the same way. One that n8n connects to
directly is refused: switch it with `rpa enroll` first ([section 5 of the Windows guide](windows.md#5-the-rpa-command)).

## 7. Network: the proxy and RPA Control's certificate

- **Proxy**: the RPA Supervisor holds a long connection to RPA Control and uses the machine's system proxy when one is
  set. Put RPA Control's host name on the proxy's bypass list (and on any proxy that inspects TLS), so that the
  connection goes straight to it: a proxy that ends long connections or replaces the certificate breaks it.
- **The certificate**: each machine checks RPA Control's certificate against the Windows trust store. With your own
  certificate authority, deploy its certificate to **Trusted Root Certification Authorities** of the machines first
  (a group policy, or an Intune trusted certificate profile). The MSI has no `CONTROL_CA` property to pin RPA Control
  to one authority: in production, use a certificate authority for RPA Control that issues nothing else the machines
  trust.

## 8. Signed packages and application control

The MSI of this version is not signed, and neither are the scripts in it. Its custom action starts Windows PowerShell
with `-ExecutionPolicy Bypass`, which a group policy that sets the execution policy (**Turn on Script Execution**)
overrides: under such a policy the install fails. Exclude the machines from that policy for the install, or wait for a
signed package.

When the package is signed, allow it by its publisher instead of by path or hash:
- **AppLocker**: a publisher rule for **Windows Installer** files from the MSI (`Get-AppLockerFileInformation
  rpa-windows-x64.msi | New-AppLockerPolicy -RuleType Publisher -User Everyone`), and the same for the programs and
  scripts in `C:\Program Files\RPA Runner` (Executable and Script rules).
- **WDAC (App Control for Business)**: a signer rule from the signed files: `New-CIPolicy -Level Publisher -Fallback
  Hash -ScanPath "C:\Program Files\RPA Runner" -UserPEs -FilePath rpa.xml`, merged into your policy.

## 9. Uninstall

```
msiexec /x {<product code>} /qn /norestart /l*v C:\Windows\Temp\rpa-msi-remove.log
```

It removes the service, the scheduled tasks, the programs and the package. It keeps, and its log lists under `RPA:`:
`C:\ProgramData\RPA Runner` (with `connection.json`), the bot user, and the machine key in the Windows key store. The
machine stops connecting to RPA Control. On RPA Control's side, `control revoke <name>` refuses it for good.

To install it again under the same name, run `control release <name>` on RPA Control's side first, then push the
install line with a new token: the new install makes a new machine key. To remove the data and the user too, follow
[section 9 of the Windows guide](windows.md#9-upgrade-and-uninstall).
