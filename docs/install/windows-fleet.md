# Installing RPA on many Windows machines (the MSI)

**For:** the Windows administrator who installs many machines with a management tool. **What:** the MSI, its properties, and how to push it with Intune or Configuration Manager.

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
- When that step fails on a first install (RPA Control refuses the token, for example), the installer removes what it
  made and puts back what it changed, Windows Installer removes the package files, and `msiexec` ends with 1603.
  Nothing is registered and nothing is left: no programs, data directory, service, task, stored password or machine
  key, and no bot user the install created. The same command can run again. A failed upgrade is section 6.
- When RPA Control took the enrollment and the step then failed on the machine (its answer was lost on the way, or a
  file could not be written), the machine is undone the same way, but RPA Control keeps the machine under its name,
  and one use of the token is spent. The same command then ends with 1603 again, and the log says (here for
  `https://rpa.example.com` and the name `PC-0042`):
  ```
  RPA: The step "enroll this machine with RPA Control" failed: The enrollment did not go through: RPA Control at rpa.example.com:443 refused the enrollment as PC-0042: HTTP 409 name_taken. RPA Control has the name PC-0042 already: another machine is enrolled under it, or a revoked machine whose name was not released. If that machine is gone, run control release PC-0042 on RPA Control's side and enroll again; else enroll this machine under another name with -Name.
  ```
  Run `control release <name>` on RPA Control's side, then the same command again. A management tool that runs the
  install again by itself gets the same refusal on every try until then.

The machines need what [section 1 of the Windows guide](windows.md#1-before-you-start) lists for an install through
RPA Control: 64-bit Windows Server 2019 or later, RPA Control's `https://` address reachable, and its certificate
trusted.

## 1. The install command

The MSI is `rpa-windows-x64.msi` on the GitHub Release `desktop-v<version>`, beside `rpa-windows-x64.zip`, with its
SHA-256 (`rpa-windows-x64.msi.sha256`), its SBOM (`rpa-windows-x64.msi.cdx.json`) and a build attestation. It holds
the files of `rpa-windows-x64.zip` of the same release, and it is built from that zip in the same run. Check it before
you push it, with the release's version in place of `<version>`:

```sh
gh attestation verify rpa-windows-x64.msi --repo jb-n8n/n8n-nodes-rpa \
  --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml \
  --source-ref refs/tags/desktop-v<version>
sha256sum -c rpa-windows-x64.msi.sha256
```

In PowerShell, compare `(Get-FileHash rpa-windows-x64.msi -Algorithm SHA256).Hash` with the hash in
`rpa-windows-x64.msi.sha256`. The package is not code-signed: the attestation and the SHA-256 are how you check the
MSI, and `rpa-windows-x64.zip` with the same two commands (its own `.sha256`). Windows shows an unsigned MSI as from an
unknown publisher: started by hand, User Account Control says **Publisher: Unknown**, and a copy a browser downloaded
can get a SmartScreen warning first. Pushed with `msiexec /qn` as SYSTEM (Intune, Configuration Manager) it shows
nothing, and neither tool needs a signed MSI.

The MSI takes no secret on its command line. Each secret goes in a file on the machine: the enrollment token
(section 4), and where you need them, the proxy's user name and password (section 7) and the password of an existing
bot user. Make a new folder for these files on a local drive that only administrators and SYSTEM can open:

```
mkdir C:\rpa-setup
icacls C:\rpa-setup /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
```

Write the token to `C:\rpa-setup\enrollment-token.txt`, then run:

```
msiexec /i rpa-windows-x64.msi /qn /norestart /l*v C:\rpa-setup\rpa-msi.log CONTROL_URL=https://rpa.example.com ENROLLMENT_TOKEN_FILE=C:\rpa-setup\enrollment-token.txt
```

`/qn` installs with no window, `/l*v` writes a full log, here into the folder only administrators and SYSTEM can open,
not a shared one such as `C:\Windows\Temp`, so no other user can read it or put a file in its place. Exit code **0**
is done, **3010** is done with a restart pending, anything else failed: the log says why, in the lines that start with
`RPA:` (the installer's own output).

The MSI reads each file once, as the account that runs `msiexec`, and keeps what it holds out of every log and every
command line. It refuses a file another user could change or replace, since the token picks the pool the machine
enrolls in and the passwords pick the accounts it uses. The MSI does not delete a file: remove it after the install.

A secret given as a property on the command line stops the install with 1603. Its `RPA:` line names the file
property to use instead, and nothing is changed.

The properties:

| Property | Value |
|---|---|
| `CONTROL_URL` | RPA Control's `https://` address. Needed for a first install. |
| `ENROLLMENT_TOKEN_FILE` | The full path of a file that holds the enrollment token (`rpa_et_…`, section 4) and nothing else: one line, at most 4 KiB, on a local drive in a folder only administrators can change. Needed for a first install. The MSI does not delete the file. An upgrade does not need it. |
| `MACHINENAME` | The name the machine enrolls under. Default: the computer's name. |
| `BOTUSER` | The bot user. Default `rpa-runner`, which the install creates. A domain user, `DOMAIN\name` with the domain's short name, must exist in your directory: the install never creates or changes one ([windows-domain.md](windows-domain.md)). Without `BOTUSER`, an upgrade keeps the user of the install; an upgrade that names another `BOTUSER` moves the install to that user and replaces the tokens. |
| `BOTPASSWORD_FILE` | The full path of a file that holds the password of an existing `BOTUSER`, local or domain, and nothing else: one line, at most 4 KiB, on a local drive in a folder only administrators can change. Needed for a domain user. Leave it out for a user the install creates. An upgrade does not need it. When your directory changes a domain user's password, store the new one with `rpa set-password`. |
| `SIGNINMODE` | `unattended`, the default. A machine that dials out runs unattended, so `autosignin` and `signedin` are refused. On Windows Server, `unattended` signs the bot user in through a Remote Desktop connection from the machine to itself. Whether that needs Remote Desktop Services client access licences is for you to settle with your Microsoft licence terms: [the licensing note](licensing.md#remote-desktop-to-windows-server) records what Microsoft's documents say. |
| `WITHBROWSER` | `0`, the default. A machine that dials out has no browser, so `1` is refused. |
| `CONTROL_CA` | The full path of a file on the machine with the certificate of the root CA RPA Control's certificate must chain to (section 7). Default: the Windows trust store. |
| `PROXY` | The proxy to RPA Control: its address (`http://proxy.example.com:3128`) or its PAC file's URL (section 7). Default: the machine's WinHTTP proxy, else directly. Hidden, as a PAC file's URL can hold a key. |
| `PROXY_CREDENTIAL_FILE` | The full path of a file with the proxy's user name on its first line and its password on its second, for a proxy that asks for them (section 7): at most 4 KiB, on a local drive in a folder only administrators can change. An upgrade does not need it. |

The installer refuses any other value, with the reason in the log, and changes nothing. Settings change only through
a new install or an upgrade with the properties: a repair (`msiexec /f`) changes nothing and runs no installer.

**Hidden** properties: Windows Installer writes `**********` in their place in every log line, the command line it
logs included, and keeps them out of the registry. What the MSI reads from the files is hidden the same way. The MSI
hands both to the installer on its input, never on a command line, and the installer says only whether each was
given. What Windows Installer cannot hide is the `msiexec` command line itself, which shows `PROXY` while the install
runs. With
PowerShell's module logging, script block logging and transcription on (the group policies of Windows PowerShell and
of PowerShell 7), the enrollment token, the bot user's password, the proxy's user name and password and a PAC file's
URL with a key in it are in none of those logs: the project's tests install with them on.

**The version.** Programs and Features shows the name `RPA Runner <version>` and the MSI's version. A release `X.Y.Z`
is MSI version `X.Y.Z`: `0.4.0` is `0.4.0`. Use that number wherever a tool compares versions.

### Allowing your application

A new install's policy allows no app. Allow yours with the policy tool, pushed by the same management tool as a
command that runs as SYSTEM (an Intune platform script, or a Configuration Manager script or program):

```
"C:\Program Files\RPA Runner\runner\RpaPolicy.exe" allow-app "C:\Program Files\Your App\YourApp.exe" --pin-hash --yes
```

The tool takes `--yes` and `--policy` only from an administrator's console or from the SYSTEM account. Exit code
**0** means the policy allows the app, now or already. As SYSTEM without `--yes`, nobody can answer its question, so
it changes nothing and ends with **1**. `--pin-hash` pins the file's SHA-256: after an app update, run the command
again. A change file with write controls and gated keys goes the same way, with `apply <file> --yes` in place of
`allow-app` and the file on a local drive. [Allow your own app](windows.md#8-allow-your-own-app) says what a change
does.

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
   `0.4.0`, `0.4.0`). Each build has its own product code, so each version is its own app (section 6).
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

The token goes in a file, given with `ENROLLMENT_TOKEN_FILE`, so it is on no command line: the management tool's
console, its logs on each machine (the Intune Management Extension's logs, Configuration Manager's `AppEnforce.log`)
and Windows' process auditing see only the path. The same holds for `PROXY_CREDENTIAL_FILE` and `BOTPASSWORD_FILE`.
Put the files on each machine before the install, and remove them after the install. How a file gets there is up to
you: whatever carries it sees what it holds.

Treat the token as used once the rollout starts: keep it short-lived, approval on, and end it afterwards. Where the
proxy takes the machine's account, leave `PROXY_CREDENTIAL_FILE` out.

## 5. Enroll at first boot, never image an enrolled machine

An enrolled machine holds its identity: `connection.json` in `C:\ProgramData\RPA Runner` and a machine key in the
Windows key store. Every copy of an image made from it would claim to be that one machine. Build the image without
RPA, and install the MSI on each machine after its first boot (an Intune or Configuration Manager deployment, or a
task that runs once at startup), so that each machine enrolls with a key of its own.

## 6. Upgrade

Push the MSI of the new version with the same command line. Windows Installer replaces the version installed (the MSI
keeps the same upgrade code across versions), and the installer upgrades RPA in place: the enrollment, the machine
key, the bot user and the data stay, and the token, `CONTROL_URL`, `MACHINENAME` and the route of section 7 are not
used (the log says so). `rpa set-route` changes the route. The files you removed after the install are not needed:
an upgrade goes on without them. An older MSI than the one installed is refused.

When an upgrade fails, `msiexec` ends with 1603 and Windows Installer puts the earlier version back, registered as
before. The installer puts back what it changed: the enrollment, the machine key, the bot user, the data, the service
and the tasks stay, and the machine connects again. When it failed after it copied the new programs, those stay in
`C:\Program Files\RPA Runner`; pushing the MSI again finishes the upgrade.

In Intune, add the new version as a new Win32 app with its own detection rule, and set **Supersedence** to the old one
with **Uninstall previous version: No**. In Configuration Manager, add a supersedence relationship on the new
application, without **Uninstall**. An uninstall first would remove the programs and run the next install as a first
install.

A machine installed with `Get-Rpa.ps1` that dials out to RPA Control upgrades the same way. The MSI refuses one that
n8n connects to directly: remove that install with `Uninstall-Rpa.ps1` first, or upgrade it with `Get-Rpa.ps1`.

## 7. Network: the proxy and RPA Control's certificate

The properties give what `-Proxy`, `-ProxyCredential` and `-ControlCa` give the installer by hand; the
[proxy guide](windows-proxy.md) has the rules, what the machine says, and what to do when it is refused. The install
checks the route before its first step, so a proxy or a CA that would fail refuses the install before anything
changes. The check sends no credential: RPA Control refuses it, and that refusal says RPA Control answers. An upgrade keeps the machine's route; to change it, run `rpa set-route` on the machine
([Changing the route](windows-proxy.md#6-changing-the-route)), which needs no token.

- **Proxy**: without `PROXY`, the machine takes its WinHTTP proxy (`netsh winhttp show proxy`), else goes directly.
  With `PROXY_CREDENTIAL_FILE`, the user name and password in the file go to the proxy as the proxy guide's table
  says, and the machine keeps them encrypted for itself (DPAPI). Without it, a proxy that asks gets the machine's
  account (NTLM or Negotiate). The RPA Supervisor holds a long connection to RPA Control: put RPA
  Control's host name on the bypass list of a proxy that ends long connections or inspects TLS.
- **The certificate**: without `CONTROL_CA`, each machine checks RPA Control's certificate against the Windows trust
  store; with your own certificate authority, deploy its certificate to **Trusted Root Certification Authorities**
  first (a group policy, or an Intune trusted certificate profile). With `CONTROL_CA`, only a certificate that chains to
  that root CA is accepted, and a proxy that inspects TLS is refused. Pin it in production. Put the file on each machine
  before the install, on a local drive in a folder only administrators can change, and give its full path: the install
  refuses a file another user could change or replace, since it picks the CA the machine trusts. The machine keeps a
  copy, so the file can go afterwards.

### Post-quantum key exchange

The connection from each machine to RPA Control (the enrollment, the machine's own connection and each run's data
channel) is TLS. With a post-quantum hybrid group, its key exchange joins ML-KEM to a classical curve: traffic recorded
now cannot be decrypted later by someone who breaks the classical curve alone, with a quantum computer for example.
RPA Control's certificate and how the machine checks it stay as they are.

On the machine, the connection uses Windows TLS (Schannel), whose groups are one setting for every program on the
machine. The installer, the MSI and `rpa set-route` never change it: that choice is yours.

- **Which Windows has it**: the hybrid groups `x25519_mlkem768`, `secp256r1_mlkem768` and `secp384r1_mlkem1024` are
  in Windows TLS 1.3 from the builds Microsoft lists on
  [TLS supported groups](https://learn.microsoft.com/en-us/windows/win32/secauthn/tls-supported-groups-in-windows-11-24h2-and-later):
  Windows Server 2025 and Windows 11. Microsoft lists only those, so on Windows Server 2022 and 2019 the connection
  stays classical (Windows Server 2019 has no TLS 1.3).
- **Off by default**: Windows has these groups turned off.
- **Turning it on**: the group policy **ECC Curve Order** (**Computer Configuration > Administrative Templates >
  Network > SSL Configuration Settings**), enabled, with the priority list of every group the machine may use
  ([Manage TLS](https://learn.microsoft.com/en-us/windows-server/security/tls/manage-tls#manage-tls-ecc-order)).
  Put `x25519_mlkem768` first, then the groups Windows uses by default, `curve25519`, `nistP256` and `nistP384`. A
  group the list leaves out is off for every program on the machine: without the classical groups after the hybrid
  one, software that connects to servers without post-quantum support stops working. The new list takes effect at the
  machine's next restart.
- **Checking it**: `rpa status` on the machine says
  `Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)`, or
  `off, or this Windows build does not have it`. It reads the list with `Get-TlsEccCurve`, from Windows's TLS PowerShell
  module, and changes nothing: check after the restart. That `Get-TlsEccCurve` shows the policy's list, and that the RPA
  Supervisor then uses the hybrid group, are not verified by this project's tests. The proof is RPA Control with `RPA_CONTROL_TLS_POST_QUANTUM=require`: its listener
  then accepts only TLS 1.3 with a hybrid group, so a machine that connects to it uses one, and a machine that cannot is
  refused. Try it with one machine first.
- **RPA Control's side**: by default it offers the hybrid group first and still accepts a classical machine, so a
  machine can be turned on, or not, on its own.

## 8. Application control and checking the package

The package is not code-signed: the MSI has no Authenticode signature, and neither have the programs and scripts in
it. Check each download as in [section 1](#1-the-install-command), by its build attestation and its SHA-256. Its custom
action starts Windows PowerShell with `-ExecutionPolicy Bypass`, which a group policy that sets the execution policy
(**Turn on Script Execution**) overrides: under such a policy the install fails. Exclude the machines from that policy
for the install.

With no publisher to allow, allow the package by file hash or by path:
- **AppLocker**: hash rules for the MSI (`Get-AppLockerFileInformation rpa-windows-x64.msi | New-AppLockerPolicy
  -RuleType Hash -User Everyone`, a **Windows Installer** rule), and for the programs and scripts in
  `C:\Program Files\RPA Runner` (Executable and Script rules), or path rules for that folder, which only
  administrators can change.
- **WDAC (App Control for Business)**: hash rules from the installed files: `New-CIPolicy -Level Hash -ScanPath
  "C:\Program Files\RPA Runner" -UserPEs -FilePath rpa.xml`, merged into your policy.

Every release has new hashes: add the next release's rules before you push its MSI.

**Antivirus and endpoint detection.** RPA needs no exclusion from scanning: do not exclude
`C:\Program Files\RPA Runner` or its data folder. On Windows Server 2022 (21H2) with Microsoft Defender Antivirus as
Windows ships it (real-time protection, behavior monitoring and on-access scanning on, no exclusions), an install of
0.3.0 and a run of the sample bot gave no detection. That is one product at one signature version: try your own
before a rollout. What an endpoint detection product may ask about, because RPA does these things
([Running with nobody signed in](windows.md#running-with-nobody-signed-in)):
- the **RPA Supervisor** service runs as SYSTEM,
- it keeps the bot user's password in an LSA secret (`L$RpaRunnerBotPassword`),
- it signs the bot user in through a Remote Desktop connection from the machine to itself when a run arrives,
- the installer starts Windows PowerShell with `-ExecutionPolicy Bypass`,
- the runner drives other programs' windows through UI Automation, as the bot user.

## 9. Uninstall

Before you stop, restart or uninstall a machine that may be running a bot, drain it. On the machine, as an
administrator or as SYSTEM (an Intune or Configuration Manager script runs as SYSTEM):

```
"C:\Program Files\RPA Runner\runner\RpaSupervisor.exe" drain --timeout 3600
```

The machine takes no new run, the run in progress goes on, and the command waits until it has ended. RPA Control's
console shows the machine as **Online, busy** meanwhile. The drain covers the runs that come through RPA Control. It
lasts until `drain --cancel` or until the RPA Supervisor starts again, so a machine that was stopped and started takes
runs with nothing to undo.

| Exit code | Meaning |
|---|---|
| `0` | No run is in progress and the machine takes no new one: stop it now. Also the answer of `drain --cancel`. |
| `3` | The run did not end within `--timeout` (or the command was interrupted, or the drain was cancelled meanwhile). The drain is cancelled and the machine takes runs again. |
| `4` | The RPA Supervisor is not installed, not running, not enrolled, or did not answer. |
| `1` | Not run as an administrator. |
| `2` | Wrong arguments. |

Without `--timeout` the command waits as long as the run takes.

Then uninstall:

```
msiexec /x {<product code>} /qn /norestart /l*v C:\rpa-setup\rpa-msi-remove.log
```

Its log goes into a folder only administrators and SYSTEM can open (made as in section 1), for the same reason.

It removes the service, the scheduled tasks, the programs and the package. It keeps, and its log lists under `RPA:`:
`C:\ProgramData\RPA Runner` (with `connection.json`), the bot user, and the machine key in the Windows key store. The
machine stops connecting to RPA Control. On RPA Control's side, `control revoke <name>` refuses it for good.

To install it again under the same name, run `control release <name>` on RPA Control's side first, then push the install
line with a new token: the new install makes a new machine key. The uninstall removed the bot user's stored password, so
that line needs `BOTPASSWORD_FILE` (a domain user's line has it already): without it the install stops with 1603, its
`RPA:` line names `BOTPASSWORD_FILE`, and it changes nothing. For a bot user the install made, nobody knows its
password: on the machine, set a new one
(`Set-LocalUser -Name rpa-runner -Password (Read-Host 'New password' -AsSecureString)`), remove `C:\ProgramData\RPA Runner\runner-certificate.pfx.bin` (the runner cannot read it after a
new password, and makes a new one), and put that password in the file `BOTPASSWORD_FILE` names.

To remove the data too, download `rpa-windows-x64.zip` of the same version (check it as in section 1), unpack it on a
local drive into a folder only administrators can change, and run in an administrator Windows PowerShell
`powershell.exe -ExecutionPolicy Bypass -File <folder>\rpa-windows-x64\Uninstall-Rpa.ps1 -RemoveData`. It removes
`C:\ProgramData\RPA Runner` with `connection.json`, and keeps the bot user and the machine key; remove a local bot user
with `Remove-LocalUser <name>`.
Windows keeps the removed user's profile folder (`C:\Users\<name>`), with whatever the bot saved there, until an
administrator deletes it; a later install that makes the user again gets a new folder beside it.

To stop and start a pool's machines with demand instead of removing them, see
[Pools of Windows machines](../guides/scaling.md#pools-of-windows-machines).
