# Installing RPA on a Windows machine

**For:** the administrator of a Windows machine the bots work on. **What:** the install, the bot user's sign-in, the `rpa` command, allowing apps, upgrades, new tokens and certificates, and what to do when something fails.
For the short path from nothing to a running bot, follow [Your first Windows desktop bot](../guides/desktop-bot.md).

What the package puts on the machine:
- **The desktop runner** (`RpaRunner.exe`): it runs n8n's desktop steps in Windows apps.
- **The browser**, only when you add it with `-WithBrowser`: Chromium behind a token check with its own certificate,
  on `wss://<machine>:3000`. It comes in a second zip, `rpa-browser-windows-x64.zip`.
- **The policy tool** (`RpaPolicy.exe`): with it an administrator decides which apps the runner may start.
- **The RPA Recorder** (`RpaRecorder.exe`, Start menu **RPA Recorder**): records a flow ([Record a bot](../guides/record-a-bot.md)).
- **ERP Demo**, a small sample app.

n8n reaches the runner in one of two ways:
- **Through RPA Control** (`-ControlUrl`): the machine dials out to RPA Control, the service n8n asks for a free machine.
  The install makes no inbound firewall rule, and nothing on the network reaches the runner. RPA's own programs listen
  for nothing from the network, Windows' Remote Desktop service is on because the sign-in uses it from the machine to
  itself, and the machine's firewall decides whether port 3389 can be reached from the network: the installer opens no
  rule for it. Use it wherever you run RPA Control, and always where n8n cannot reach the machine (a NAT, a home or
  office network, another cloud).
- **Directly** (`-AllowFrom`): n8n connects to the runner at `wss://<machine>:8765/rpa/v1`. This is for a machine
  where the bot user stays signed in.

The runner (and the browser, when installed) runs in the Windows session of one user, the **bot user** (`rpa-runner`
by default). A Windows service cannot drive a desktop, so the bot user is signed in whenever a run works: through RPA
Control on Windows Server, a service signs it in for each run ([section 4](#4-signing-in)).

**Who trusts whom.** Treat this machine as part of your n8n: whoever can use its RPA credentials in n8n can act on it
as the bot user, as with the robot machine of other RPA tools. Give the bot user only the access its work needs, and
limit who can reach its ports.

The package was tested on Windows Server 2022, and CI installs it on Windows Server 2025. Windows 10, Windows 11 and
Windows Server 2019 meet its requirements but were not tested. It is open source under the [MIT licence](../../LICENSE),
provided as is: try it on a machine you can rebuild first.

## 1. Before you start

- **Windows**: 64-bit Windows Server 2019 or later (Windows 10 1809 or later and Windows 11 work with `-AutoSignIn` or
  a person who signs in, not unattended, and so not through RPA Control).
- **Disk**: about 3.5 GB free on drive C.
- **An administrator account**, for the install and for every change to the policy.
- **The network path**: through RPA Control, this machine opens RPA Control's `https://` address, and nothing has to
  reach this machine. Directly, n8n must reach TCP port **8765** (the runner) on this machine, and **3000** with the
  browser: note n8n's IP address as this machine sees it (for `-AllowFrom`), and open the port in any firewall between
  them (a cloud security group).
- **n8n** self-hosted, with the RPA node 0.4.0, the release of this Windows package.
- **Licences**: read [the licensing note](licensing.md) and settle with your licensing contact what Windows needs.

Run every command on this page in **Windows PowerShell 5.1 opened with "Run as administrator"** in your own
administrator session. Not PowerShell 7 (`pwsh`) and not "Windows PowerShell (x86)": the installer refuses both.

## 2. Install

Get the install script and check it:

```powershell
Set-Location $env:USERPROFILE\Downloads
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
Invoke-WebRequest -UseBasicParsing https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v<version>/Get-Rpa.ps1 -OutFile Get-Rpa.ps1
gh attestation verify Get-Rpa.ps1 --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v<version>
```

Run the script only when `gh` says the verification succeeded: it runs as administrator, and it holds the hash of each
zip. Without the GitHub CLI (signed in) here, check it on another machine ([section 12](#12-download-and-check-by-hand)) and copy it.

The first line keeps the script out of `C:\Windows\system32`, where an administrator PowerShell starts. `<version>` is
the latest Windows release's not marked Pre-release, such as `0.4.0`, from the [Releases
page](https://github.com/jb-n8n/n8n-nodes-rpa/releases). `Get-Rpa.ps1` prints its own SHA-256 first. That value comes
from the script itself, so it says nothing about a copy you did not check first with `gh attestation verify`. It then
downloads `rpa-windows-x64.zip` and its `.sha256` from the release, compares the zip's SHA-256 with that file and with
the one the script names, and checks the build attestation with the GitHub CLI at `C:\Program Files\GitHub CLI\gh.exe`
when it is installed and signed in (never a `gh` on PATH; without it, two lines say so and give the command to check it
elsewhere). It unpacks into `C:\Program Files\RPA package\<version>`, checks that only administrators can change that
folder, and starts `Install-Rpa.ps1` with your parameters. A failed hash or attestation check stops it before anything
is unpacked; the folder's access rules are checked after the unpack, before the installer starts. `-RequireAttestation`
makes the attestation check mandatory, and `-Zip <path>` takes a zip you have downloaded (with its `.sha256` beside it).

### Through RPA Control

RPA Control's side (the service, its `https://` address and certificate, the enrollment token, `control machines`):
[Desktop bots through RPA Control](rpa-control.md), steps 5, 8 and 9. This machine needs that address and a token, and
must trust RPA Control's certificate (your own authority in its trusted roots, or pinned): [proxies and the pinned CA](windows-proxy.md).
Save the token as the one line of a file in the Downloads folder (`notepad token.txt`), then install and remove it:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt
Remove-Item .\token.txt
```

Without a file, `-EnrollmentToken (Read-Host 'Enrollment token' -AsSecureString)` asks for the token without showing
it. A token typed as text on the command line is refused. The installer lists what it will change and asks you to type
`YES`. Its last step enrolls the machine under the computer's name (or `-Name <name>`) and prints
`This machine is enrolled with RPA Control as <name> in pool <pool> (machine id <id>).` When RPA Control approves each
new machine, it adds `Its status is pending`: run `control approve <name>` on RPA Control's side. Here, `rpa status`
([section 5](#5-the-rpa-command)) shows RPA Control's address and the machine id. In n8n: [section 6](#6-connect-n8n).

The install is unattended (section 4) and has no browser. For a new bot user with no sign-in mode, the list starts with
`No sign-in mode was given, so this install is unattended (-Unattended): the default on Windows Server for a new bot user with -ControlUrl.`
On a direct install it is refused: remove that with `Uninstall-Rpa.ps1` first. Many machines: [the MSI](windows-fleet.md).

### Directly

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
.\Get-Rpa.ps1 -AllowFrom <n8n's IP address> -AutoSignIn
```

The install has no browser unless you add `-WithBrowser`. With it, `Get-Rpa.ps1` also downloads
`rpa-browser-windows-x64.zip` from the same release, checks it the same way, and unpacks it into the package folder
(with `-Zip`, give it with `-BrowserZip <path>`). To add the browser later, run the same `Get-Rpa.ps1` again with
`-WithBrowser`: it gets and checks only the browser zip, unpacks it into the package folder's `rpa-windows-x64` and
starts the installer, when that folder holds the package of the same version, only administrators can change it, and
it has no browser yet; otherwise it stops and says why. Without `Get-Rpa.ps1`, unpack the browser zip into that folder
(`Expand-Archive <zip> -DestinationPath "<that folder>"`) and run `Install-Rpa.ps1 -WithBrowser`.

The installer lists what it will change and asks you to type `YES`. A direct install is for a signed-in bot user:
`-AutoSignIn`, or `-UserPassword` and a person signs it in (section 4). Unattended needs RPA Control: `-Unattended`
without `-ControlUrl` is refused before anything changes. Behind a NAT the installer asks once for the address n8n
can reach this machine at (`-Address` below). Where n8n cannot reach this machine at all, use RPA Control instead.

### Both ways

Each zip carries the licences of the software by others in it: `THIRD-PARTY-NOTICES.md` and the folder `licenses` in
the package, `browser\THIRD-PARTY-NOTICES.md` and `browser\licenses` in the browser zip. The installer copies them to
`C:\Program Files\RPA Runner` with the rest of each zip, and `-NoBrowser` removes the browser's with its files.

The parameters (all of them work with `Get-Rpa.ps1` and `Install-Rpa.ps1`):

| Parameter | What it does |
|---|---|
| `-ControlUrl <https address>` | RPA Control's address: the machine dials out to it and is enrolled as the install's last step, under the computer's name or `-Name <name>`. No inbound firewall rule. Unattended only, without the browser, on a machine without RPA. |
| `-EnrollmentTokenFile <file>` | With `-ControlUrl`: a file whose one line is the enrollment token, in a folder only administrators can change (also for `-ControlCa` and `-ProxyCredentialFile`). It is read once, before the first step. |
| `-EnrollmentToken <SecureString>` | With `-ControlUrl`: the token, for example `-EnrollmentToken (Read-Host 'Enrollment token' -AsSecureString)`. It is never shown or written to the install log. |
| `-AllowFrom <IP address>[,<IP address>...]` | The firewall rules let in only these IP addresses (or ranges such as `10.0.0.0/24`; a host name is refused), normally the n8n host's. List every address of n8n's workers in queue mode. |
| `-AllowFromAnyAddress` | The rules let in any address, on Domain and Private networks. On a Public network (most cloud machines) add `-IncludePublicNetwork`. |
| `-NoFirewall` | Leave Windows Firewall alone. A first direct install needs one of these three. |
| `-Address <name or address>` | The name or address n8n reaches this machine at, for the Connection Lines. `rpa connection` and upgrades keep it. Without it, behind a NAT (this machine's address towards the one `-AllowFrom` address is private, and that address is not), the installer asks for it once after `YES`, and Enter keeps the private one. Not with `-Force` or `-Unattended`. |
| `-User <name>` | The bot user. Default `rpa-runner`, created as a standard user. An existing administrator is refused. |
| `-UserPassword <SecureString>` | A password for the bot user, for example `-UserPassword (Read-Host 'Password' -AsSecureString)`. Give one you keep if a person will ever sign in as the bot user. |
| `-Unattended`, `-IdleSeconds <n>` | Nobody signed in: a service signs the bot user in for each run RPA Control sends and out `-IdleSeconds` (15) after it. Windows Server only, with `-ControlUrl`. |
| `-AutoSignIn` | Windows keeps the bot user signed in. |
| `-RunnerPort`, `-BrowserPort` | Other ports than 8765 and 3000. |
| `-WithBrowser` | Add the browser (see [Who can reach the ports](#who-can-reach-the-ports)). It needs the browser zip. |
| `-NoBrowser` | No browser, which is the default. On an install that has the browser, it removes the browser. |
| `-Force` | Do not ask, and upgrade even while a run is going on. |

At the end it prints `RPA is installed.`, what is installed and `Next:`. Where everything is goes to `install.log` in
the install folder.

## 3. What the install changes

- **Programs** in `C:\Program Files\RPA Runner` (only administrators can change them): `runner\`, `recorder\`,
  `scripts\`, `erp-demo\`, `rpa.cmd`, the uninstaller, and `install.json` with the install's parameters.
- **Data** in `C:\ProgramData\RPA Runner`: `policy.json` (allows no app yet), the runner's token `token`, the
  certificate the runner makes at its first start, `logs\`, `policy-backups\` and `policy-changes\`.
- **The bot user**, when it did not exist: a local standard user.
- **A scheduled task**, `\RPA\RPA Runner`: it starts the runner at the bot user's sign-in, and again within 10 s after it exits.
- **A firewall rule**, `RPA-Runner-In`, on a direct install without `-NoFirewall`. Nothing else in the firewall changes.
- **Through RPA Control**: `connection.json` in the data (RPA Control's address and the machine id; only SYSTEM and
  administrators can read it), and a machine key in the Windows key store that cannot be exported. The runner listens
  on `127.0.0.1` only, and the RPA Supervisor on no address.
- **A Start menu entry** for all users, **RPA Recorder**. With `-Unattended` or `-AutoSignIn`: what section 4 lists.
- With `-WithBrowser`, also: `browser\` in the programs, the token `browser-token` and the browser's certificate in the
  data, the task `\RPA\RPA Browser` and the firewall rule `RPA-Browser-In` for port 3000.

### Who can reach the ports

The runner and the browser accept anyone who can reach their port and has their token. With the runner's token, a
caller drives the apps the policy allows. With the browser's token, a caller acts as the bot user through the browser:
it can open any address this machine reaches and read any file the bot user can read, the runner's token included.
The runner's policy does not limit that. So add the browser only when your bots need a browser on this machine (a site
only this machine reaches). Otherwise keep the default and run the browser elsewhere. Either way, use `-AllowFrom`.

Installed directly, n8n opens the connection to this machine. So n8n must be able to reach the runner's port: a
firewall rule for n8n's address, and the address n8n reaches it at in the Connection Line (the installer's `-Address`
or its question, or `rpa connection -Address`). The runner and the browser listen themselves and check their token
inside TLS. On a private network both machines join (a VPN, two joined cloud networks), use `-AllowFrom <n8n's IP
address on it>`. Through RPA Control, nothing reaches the ports: the RPA Supervisor dials out instead.

## 4. Signing in

The runner drives apps only while the bot user's desktop is signed in and unlocked. On a locked or disconnected desktop
a run fails `runner_unavailable` and says which. There are three ways:

| Mode | How | For |
|---|---|---|
| **Unattended** (`-Unattended`) | A service signs the bot user in for each run RPA Control sends, and out after the idle time. Nobody stays signed in. | Windows Server 2019 or later, through RPA Control only. The default there for a new bot user with `-ControlUrl`. |
| **Automatic sign-in** (`-AutoSignIn`) | Windows signs the bot user in at every start and keeps the desktop unlocked. | A direct install on a machine whose console is protected, and Windows 10 and 11. |
| **By hand** (`-UserPassword` only) | A person signs the bot user in and leaves the session open. | Trying it out. |

### Running with nobody signed in

The **RPA Supervisor** service (`runner\RpaSupervisor.exe`, as SYSTEM) holds the connection to RPA Control and listens
on no address. For each run it signs the bot user in through a Remote Desktop connection from the machine to itself,
waits until the runner listens on `127.0.0.1`, and carries the run to it. A run after a quiet time waits about 5 to 20
seconds for the sign-in. The bot user is local or a [domain user](windows-domain.md). At the end of the install, the
supervisor signs the bot user in once and waits up to 90 s for the runner to start and answer, so the first run does
not wait for that. The installer then says `<user> was signed in, and the runner answered after <n> s`, or warns.

A direct unattended install, with n8n connecting to a machine where nobody is signed in, is not offered. Unattended
work goes through RPA Control. A direct install is for a machine where the bot user is signed in (`-AutoSignIn`, or by
hand). An unattended machine has no browser: unattended browser work runs in the browser service ([Where the browser runs](README.md#where-the-browser-runs)).

What it changes:
- the bot user joins **Remote Desktop Users**,
- Remote Desktop is turned on when it is off (the registry value only, no firewall rule),
- the bot user's password is stored in the LSA secret `L$RpaRunnerBotPassword`, which SYSTEM and administrators can read,
- the runner listens on `127.0.0.1` only, at its port (8765 by default).

A bot user the installer creates gets a random password nobody knows. `Uninstall-Rpa.ps1` undoes these changes.
After `Uninstall-Rpa.ps1` without `-RemoveData` the stored password is gone: [section 9](#9-upgrade-and-uninstall)
says how to install again.

- **While someone is signed in as the bot user, runs are refused.** Record and inspect as an administrator.
- **A new password** of the bot user: store it with `rpa set-password` (section 5). One an administrator set for a local
  user also needs a new runner certificate: [new passwords](windows-domain.md#4-a-new-password).
- Windows Server allows two remote sessions without the Remote Desktop Session Host role, so one administrator can
  connect during a run. Whether the bot user's session needs client access licences: [the licensing note](licensing.md#remote-desktop-to-windows-server).

### Automatic sign-in and signing in by hand

`-AutoSignIn` stores the bot user's password where Windows keeps it for automatic sign-in (the LSA secret
`DefaultPassword`), turns off the lock screen, the idle lock, sleep and the screen saver, and restarts nothing: restart
the machine afterwards. Anyone who can reach the machine's screen or console gets the bot user's desktop.

By hand: sign in as the bot user at the console and leave the session open. Disconnecting a Remote Desktop session
locks it: hand it back with `tscon <ID> /dest:console` (the ID from `query session`) before you close the window.

### Setting up an app as the bot user

An app that needs setting up in the bot user's own profile (an account in an authenticator app, a first-run wizard) is
set up once, signed in as the bot user, after it is installed for all users ([section 8](#8-allow-your-own-app)). With
automatic sign-in, do it on the console, which shows the bot user's desktop. Unattended, install with a password you
keep in your password manager (whoever knows it can act as the bot user):
`$pw = Read-Host 'Password' -AsSecureString`, then add `-Unattended -UserPassword $pw` to the install command. Then:

1. Turn off the schedules of the desktop bots, and wait until `rpa status` shows no session of the bot user.
2. Sign in as `.\rpa-runner` at the console, or over Remote Desktop (it is in **Remote Desktop Users**; the installer
   opens no firewall rule for Remote Desktop). Set the app up.
3. Sign out (**Start → rpa-runner → Sign out**): a disconnected session stays, and runs are refused while it does
   (`UserSignedIn`). Turn the schedules back on: the next run finds the app set up.

When the installer made up the password, set one first. The runner's certificate must then be made again, and what the
bot user's programs protected with the old password is lost (nothing, before an app is set up). In an administrator
Windows PowerShell:

```powershell
$pw = Read-Host 'New password' -AsSecureString; Set-LocalUser -Name rpa-runner -Password $pw
Remove-Item -LiteralPath "C:\ProgramData\RPA Runner\runner-certificate.pfx.bin"; Set-ExecutionPolicy -Scope Process Bypass -Force
& "C:\Program Files\RPA package\<version>\rpa-windows-x64\Install-Rpa.ps1" -User rpa-runner -Unattended -UserPassword $pw -Force
```

The installer checks the password and stores it for the supervisor, which reads the runner's new certificate itself:
nothing changes in n8n.

## 5. The rpa command

`C:\Program Files\RPA Runner\rpa.cmd` (not on PATH: type the full path) runs in an administrator PowerShell:

| Command | What it does |
|---|---|
| `& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens` | Prints the Connection Lines for n8n, with the tokens. Without `-ShowTokens` the tokens are hidden. Add `-Address <name or address>` for another address than the one section 6 describes. |
| `& "C:\Program Files\RPA Runner\rpa.cmd" status` | Whether the runner (and the browser) listen, the mode, the bot user's sessions, and in unattended mode the supervisor and its last failure; through RPA Control also its address and the machine id, the route (`The connection to RPA Control goes …`), the rule for its certificate (`RPA Control's certificate …`) and `Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)` or `off, or this Windows build does not have it`. No secrets. |
| `& "C:\Program Files\RPA Runner\rpa.cmd" enroll -ControlUrl <https address>` | Enrolls again a machine that dials out to RPA Control already: with a new token after `control release <name>` or a revoked key, or to move it to another RPA Control. It asks for the token without showing it. It does not make a direct install dial out, and refuses one: remove it with `Uninstall-Rpa.ps1` and install again with `-ControlUrl` and the token. On an enrolled machine, `set-route` with the same `-Proxy` (or `-ProxyFile`), `-ProxyCredentialFile` and `-ControlCa` changes its route instead, without a token: [Changing the route](windows-proxy.md#6-changing-the-route). |
| `& "C:\Program Files\RPA Runner\rpa.cmd" set-password` | Asks for a new password of the bot user without showing it (or reads it from the input), has Windows check it once, and stores it for the RPA Supervisor or automatic sign-in. A wrong one is not stored or tried again. [New passwords](windows-domain.md#4-a-new-password). |
| `& "C:\Program Files\RPA Runner\rpa.cmd" policy apply <file>` | Applies a policy change file. The tool copies the file into `policy-changes\`, shows what it changes, and asks `Apply these changes? [y/N]`. |
| `& "C:\Program Files\RPA Runner\rpa.cmd" diag [<folder or .zip file>]` | Writes one zip for support into the current folder (or the folder or `.zip` file given, never in RPA's own folders) and changes nothing else. It holds the logs (current and rotated); `install.json`, `connection.json`, `policy.json` and the supervisor's state with only named fields that hold no secret (no proxy password, no app arguments, no proxy path or query); the service and tasks; the package, Windows and WebView2 versions; the sessions (who is signed in on the console); the WinHTTP proxy; and the last enrollment or connection error. Log text goes through RPA Control's redaction (`rpa_..._` secrets, `Bearer` and `Basic` values, a URL's password and query), and this machine's tokens are taken out wherever they are. No passwords, tokens or keys. |

Do administrator work from an administrator's own session (a second Remote Desktop session on Windows Server, or a
remote shell), not with "Run as administrator" on the bot user's desktop. The policy tool writes nothing where it cannot ask.

## 6. Connect n8n

**Through RPA Control** there is no line to paste, and nothing in n8n names this machine: the **RPA Control** credential
([RPA Control install, step 7](rpa-control.md#7-the-rpa-control-credential-in-n8n)) reaches the machines of the pools
its client key names. On the node that runs the desktop steps, set **Desktop Connection** to **Through RPA Control**,
**Machine or Pool** to **A Pool** and **Pool Name** to this machine's pool (or **One Machine** and its **Machine Name**).
A workflow the import form hands over has them set when the form passes RPA Control on ([desktop bot guide](../guides/desktop-bot.md#5-run-it)).

### The direct connection

Run `rpa connection -ShowTokens` (section 5). It prints a line for the credential's **Connection Line** field:

- `rpa-runner://<address>:8765/rpa/v1#token=<token>&fingerprint=<64 hex digits>`

Its address is the one the installer was given (`-Address`, or your answer to its question behind a NAT), else the one
this machine has towards n8n when `-AllowFrom` named one address, else the computer's name. The command says which. If
n8n reaches this machine by another name or address, add `-Address <that name or address>`.

Paste the line into the setup command ([the direct connection](../guides/desktop-bot.md#one-machine-on-n8ns-network-the-direct-connection)),
which makes the **RPA Desktop Runner** credential and tests the machine, or create that credential in n8n and paste it
there; for a second machine, run it again with that line and answer `a`. n8n tests the credential when you open or save it
(`Connection tested successfully`), and checks the certificate's fingerprint before it sends the token. The test
succeeds on a locked desktop too: only a run shows that.

Each line holds a token. Paste it straight into n8n, then close the window or run `Clear-Host`. A PowerShell
transcript, or a run-command tool's history, keeps what the window shows: if a token went there, change it (section
10). Below the lines the command also prints the URL and the fingerprint separately, for older fields. The fingerprints
come from files the bot user can write, so copy them while you trust what ran as the bot user, best right after the install.

**With the browser** (`-WithBrowser`) it prints a second line,
`rpa-browser://<address>:3000/#token=<token>&fingerprint=<64 hex digits>`. Paste it into an **RPA Browser** credential
(**Mode** Browser Server), and pick it on **Import steps** of the import form, or run the setup command again, which
puts your project's only RPA Browser on a form that has none. The browser on this machine serves one session at a time,
and opens a window on the bot user's desktop. **Save as PDF** needs a browser without a window, so it fails here.

## 7. Run the sample

The sample runs ERP Demo: it signs in, searches the line items of company code 1000, reads the result count, and
exports a CSV that comes back to n8n. Its files are in [`docs/install/samples/`](samples/).

**Allow ERP Demo.** A new policy allows no app. Write the change file and apply it:

```powershell
$change = Join-Path $env:TEMP 'erp-demo-policy-change.json'
@'
{
  "allowedApps": [
    { "exe": "ErpDemo.exe", "path": "C:\\Program Files\\RPA Runner\\erp-demo\\v1\\ErpDemo.exe" }
  ],
  "writeControls": [
    { "exe": "ErpDemo.exe", "automationId": "btnPost" }
  ],
  "gatedKeys": ["Ctrl+S", "F11"]
}
'@ | Set-Content -LiteralPath $change -Encoding ASCII
& "C:\Program Files\RPA Runner\rpa.cmd" policy apply $change
```

It allows ERP Demo at its installed path, marks its Post button as a write control, and gates Ctrl+S and F11. Read
the lines the tool prints, type `y` and Enter. It answers
`Policy updated. The runner restarts within 10 seconds and uses the new policy.`

**Run it.** Download [`erp-demo.workflow.json`](samples/erp-demo.workflow.json) and import it in n8n
(**⋯ → Import → From File**). On **Export ERP Demo line items**, pick your RPA Desktop Runner credential and click
**Execute workflow**. The sample runs its steps unsigned (**Require Signed Steps** off), and its variables hold ERP
Demo's documented sign-in (`clerk` / `demo1234`). For your own bots keep signing on, and give passwords from an RPA
Secret Variables credential. The output has `values` (`out_ResultCount`: `12 line items`) and `line-items.csv` (**Binary**).

## 8. Allow your own app

Install the app for all users under `C:\Program Files`. The runner starts an app without a pinned hash only where
administrators alone can change it, its folder and every folder above it, and refuses it at a path the bot user or
any other non-administrator could change, naming the account and the file or folder.
The recorder's **Allow this app…** allows the app it recorded, and protects the buttons it clicked that save or send (below). By hand:

```powershell
& "C:\Program Files\RPA Runner\runner\RpaPolicy.exe" allow-app "C:\Program Files\Your App\YourApp.exe" --pin-hash
```

`--pin-hash` pins the file's SHA-256: after an app update, run it again. Give the app's real path on a local drive.

**Protect the writes.** Until an app's write controls and keys are in the policy, the runner gates no write in it.
**Allow this app…** proposes, in the same question, the buttons the recording clicked that have an automation id and that the
review page ticks as writes to start with (those that save, post or submit; the words exist for five languages, and for an app in another language you list its write controls yourself: [Security](../reference/security.md#desktop-runs)). It leaves out a dialog's standard buttons (ids 1 to
11, and `CommandButton_1` to `CommandButton_11` in a task dialog such as Confirm Save As) and proposes no keys. By hand, list such
buttons (`writeControls`, by `automationId`) and the keys that save (`gatedKeys`) in a change file like the sample's, and apply it
with `rpa policy apply`. A step may then press them, or any key but Tab, arrows, Home, End, PageUp, PageDown and Escape while a
window that holds such a button is open, only when it was marked as a write on approval. With AI repair, list every control that
changes data, clicked or not: repair may click any unlisted one. For an app the policy allowed already, the question says that its
bots approved earlier stop there unless that step was ticked: sign each such bot again on the import form with the step ticked.

**A web view app with a Copy button** (such as an authenticator app) also needs its web view runtime as a helper process
and clipboard reads, from the machine-wide runtime (the runner and the installer refuse a per-user one under `AppData`):

```json
{
  "helperProcesses": [
    { "exe": "msedgewebview2.exe", "pathPattern": "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\*\\msedgewebview2.exe" }
  ],
  "clipboardRead": true
}
```

A button inside the web view is listed in `writeControls` under the app's `exe`, like any other: the runner treats the
web view's helper process as the app it descends from. A page's content can change without the app changing, so AI
repair's trial click on a step it added or retargeted (probe mode) clicks a command inside the web view only when the
policy also lists a write control under `msedgewebview2.exe`; adding that entry is a deliberate extra step.

A change only adds. To remove an entry, edit `C:\ProgramData\RPA Runner\policy.json` as an administrator, then end
`RpaRunner.exe` if it runs (`Stop-Process -Name RpaRunner -Force -ErrorAction SilentlyContinue`: it starts again within
10 seconds; in unattended mode with nobody signed in it does not run, and the next sign-in reads the new policy) and
check with `RpaPolicy.exe show`. [`desktop/README.md`](../../desktop/README.md#changing-the-policy) describes every field.
What the runner can do with WPF and WebView2 apps: [Desktop support](../reference/desktop-support.md).

## 9. Upgrade and uninstall

**Upgrade.** Run the new release's `Get-Rpa.ps1` with the same `-User` and ports as the first install, and `-Force`
when a run may be going on. An upgrade keeps the bot user, the policy, the tokens, the certificates, the firewall
addresses, the sign-in mode, the address given to the installer (it asks nothing about it again) and the browser or its
absence, so the n8n credentials stay as they are. For an install with the browser, `Get-Rpa.ps1` gets the browser zip
too (with `-Zip`, give `-BrowserZip`). `-WithBrowser` adds the browser to an install without it, also with the
`Get-Rpa.ps1` of the installed version (see [Install](#2-install)). `-NoBrowser` removes it with its task, firewall
rule, token, certificate and files. `Get-Rpa.ps1` records the SHA-256 of the package zip it unpacks, in
`rpa-windows-x64.zip.sha256` in `C:\Program Files\RPA package\<version>`. Run again for the same version, it leaves that
folder as it is and stops. When the folder holds the same build, it says to run the `Install-Rpa.ps1` in it (only
`-WithBrowser` adds to that folder: the browser, when it has none yet). When it holds another build of that version (one
you built before the release, say), or has no record of its zip (you unpacked it by hand, say), it says so, also with
`-WithBrowser`: remove that folder, then run it again. An install through RPA Control stays enrolled, and a direct one
stays direct: to have it dial out, remove it with `Uninstall-Rpa.ps1` and install again with `-ControlUrl`. An app the policy
pins by SHA-256 that the upgrade replaces (ERP Demo, once pinned) is refused with `does not match the sha256 the policy
pins` until you pin it again ([section 8](#8-allow-your-own-app)).

**Another bot user.** Uninstall with `-RemoveData`, then install for the new user. That is a first install: a new
policy, new tokens and certificates, and new Connection Lines in n8n.

**Uninstall:**

```powershell
powershell.exe -ExecutionPolicy Bypass -File "C:\Program Files\RPA Runner\Uninstall-Rpa.ps1"
```

It ends the programs and removes the tasks, the firewall rules, the Start menu entry, the programs, and what
`-AutoSignIn` or `-Unattended` changed. It keeps `C:\ProgramData\RPA Runner` and the Windows user. To install again
for that user, run `Install-Rpa.ps1` from `C:\Program Files\RPA package\<version>\rpa-windows-x64` (`Get-Rpa.ps1` of
that version stops, because the folder is there). After an unattended install it stops and says the ways out (section
11). To remove the data too, sign the bot user out (`quser`, then `logoff <ID>`), and run it again from the package:
`powershell.exe -ExecutionPolicy Bypass -File "C:\Program Files\RPA package\<version>\rpa-windows-x64\Uninstall-Rpa.ps1" -RemoveData`.
Remove the user with `Remove-LocalUser rpa-runner` when you no longer need it; its folder `C:\Users\rpa-runner` stays.
Through RPA Control the machine stops connecting. `connection.json` stays with the data (`-RemoveData` removes it) and
the machine key in the Windows key store, unused. On RPA Control's side, `control revoke <name>` refuses the machine
for good and keeps its name taken; to install it again under the same name, run `control release <name>` instead.

## 10. Changing the tokens and the certificates

Each program reads its token and certificate when it starts. The installer writes a missing token, and each program
makes a new certificate at a start that finds none. After a suspected exposure, change all of them, and first find out
what ran as the bot user. In an administrator PowerShell, delete what you want changed:

| To change | Delete |
|---|---|
| The runner's token | `Remove-Item -LiteralPath "C:\ProgramData\RPA Runner\token"` |
| The browser's token | `Remove-Item -LiteralPath "C:\ProgramData\RPA Runner\browser-token"` |
| The runner's certificate | `Remove-Item -LiteralPath "C:\ProgramData\RPA Runner\runner-certificate.pfx.bin"` |
| The browser's certificate | `Remove-Item -LiteralPath "C:\ProgramData\RPA Runner\browser-cert.pem", "C:\ProgramData\RPA Runner\browser-key.pem"` |

Then run the installer of the installed version again, with the same parameters and `-Force`:

```powershell
powershell.exe -ExecutionPolicy Bypass -File "C:\Program Files\RPA package\<version>\rpa-windows-x64\Install-Rpa.ps1" -Force
```

On a direct install, then run `rpa connection -ShowTokens` and paste the new lines into the n8n credentials. Until n8n
has them, runs fail with a refused token or a fingerprint mismatch. Through RPA Control nothing changes in n8n.

The installer writes tokens of 48 characters, each one of `A-Z`, `a-z`, `0-9`, `-` and `_`. On a direct install, a
token you write into either file yourself must be at least 32 characters long, with no spaces: the runner and the
browser refuse to start with a shorter one. Through RPA Control, the runner's token must have the installer's form,
exactly 48 of those characters: with any other, the RPA Supervisor does not reach the runner, and each run fails with
`The runner did not answer ...: the runner's token could not be read` in `supervisor.log`.

## 11. When something fails

Start with `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Logs: `C:\ProgramData\RPA Runner\logs` (`runner.log`,
`runner.out.log`, `browser.err.log`, `start-runner.log`), `C:\ProgramData\RPA Runner\supervisor\supervisor.log` and
the install folder's `install.log`. Each rotates at 50 MiB (an output log at each start), keeping `.1.log` and `.2.log`.

| What you see | What it means | What to do |
|---|---|---|
| `RPA Control could not be reached at ...` (the installer's check before its first step: nothing was changed) or `The enrollment did not go through: RPA Control at ... could not be reached (...)` | This machine cannot open RPA Control's address, does not trust its certificate, or finds something else at that address. Nothing was enrolled. A refused enrollment undoes the install, so the same command can run again. | The reason in brackets names it: the name, the port, or the certificate (`it is not for <host>`, or its chain). `RPA Control did not answer at this address` means another server answers there: check the host and port in `-ControlUrl`. The sentence after it says what to check for that failure and for the way the connection went (directly, or through which proxy). With your own authority, give its certificate with `-ControlCa` ([RPA Control install](rpa-control.md#8-install-the-windows-machine)). Without `-ControlCa`, this machine must trust RPA Control's certificate through the Windows trust store. Then run the install command again. After `Get-Rpa.ps1`, run the `Install-Rpa.ps1` it started, with the same parameters. Behind a proxy, or with `-ControlCa`: [the reason and what to do](windows-proxy.md#5-when-it-is-refused). |
| `... refused the enrollment as <name>: HTTP 403 token_invalid` | The token is unknown, expired or used up, or from another RPA Control. Nothing was used. | Make a new token (`control token --pool <pool>`) and run the install command again. |
| `... refused the enrollment as <name>: HTTP 400 proof_invalid` | The address in `-ControlUrl` (host and port) is not one of RPA Control's public host names (`RPA_CONTROL_PUBLIC_HOSTS`). A new token does not help. | Give `-ControlUrl` the one address of RPA Control ([One address](rpa-control.md)), or correct `RPA_CONTROL_HOST` and `RPA_CONTROL_PORT` there and start RPA Control again. |
| `... refused the enrollment as <name>: HTTP 409 name_taken` | Another machine, or a revoked one, has this computer's name. | If it is this machine's old entry, free the name on RPA Control's side (`control release <name>`) and use a token of the same pool. Otherwise enroll under another name with `-Name <name>`. |
| `supervisor.log`: `The data channel <id> was not opened: ...` | A run through RPA Control did not start: `it was not open within 10 s of the open`, `RPA Control refused it with HTTP <status>` (401: it was offered to another machine, or too late), or `RPA Control could not be reached: ...` (the system's error). | Check that RPA Control runs: its log, and the test of the RPA Control credential in n8n. `rpa status` says the way this machine goes to RPA Control. |
| `supervisor.log`: `The data channel <id> ended before the runner was reached. ...` | The machine could not hand the run to its runner: `The bot user was not signed in within <n> s.`, `Signing the bot user in failed: <reason>`, or `The runner did not answer on 127.0.0.1:<port> within <n> s: ...` (`it refused the token of its token file (HTTP 401)`, a certificate, or the system's error). | Act on the reason as the rows below say (`UserSignedIn`, `WrongPassword`), then `rpa status`. When the runner did not answer, read `logs\runner.out.log`: `cannot read the runner certificate` there means the bot user's password was changed: remove the certificate (section 10). |
| `-Unattended needs RPA Control: ...`, or on Windows Server `Give -UserPassword for the new user <user> ...` | A direct install for nobody signed in. Nothing was changed. | Add `-ControlUrl` and the enrollment token (section 2), or install for a signed-in bot user: `-AutoSignIn`, or `-UserPassword` and a person signs it in. |
| `The first sign-in of <user> through the RPA Supervisor did not finish within <n> s (<reason>). ...` | A warning: the install is done, but the bot user was not signed in, or the runner did not start and answer in its session within 90 s. The supervisor signs the session out after the idle time. | Nothing, or act on the reason. `supervisor.log` says it after `The first sign-in ended before the runner was reached.`, and `logs\runner.log` shows whether the runner started. The first run takes longer. |
| `rpa status` says `Last sign-in or sign-out failure of <bot user>: UserSignedIn: ...` | Someone is signed in as the bot user. | Sign that session out. |
| `WrongPassword: ...` or `PasswordExpired: ...`, and `sign-ins are blocked until the service is restarted` | The stored password is wrong or expired. The supervisor stops trying so it does not lock the account. | Store the right password with `rpa set-password` (section 5), which restarts the supervisor. After an administrator set a local user's password, also change the runner's certificate (section 10). |
| `runner_unavailable: Could not connect to the desktop runner at ... Is it running, and is the port open?` | Installed directly: n8n cannot reach the runner, or the bot user is not signed in. | Run it again once. Then `rpa status`: is the runner listening, and is the bot user signed in? Check the firewall rule (`Get-NetFirewallRule -Name RPA-Runner-In \| Get-NetFirewallAddressFilter`) and the network path. |
| `runner_unavailable: the desktop runner's Windows session is locked ...` | The bot user's desktop is locked or disconnected (signed-in modes). | Sign in again, or hand the session back to the console (section 4). |
| `The desktop runner at ... refused the token.` or `The browser server at ... refused the token.` | The token in n8n is not the machine's. | Paste the Connection Line again (section 6). |
| `... presented a certificate with fingerprint ..., which is not the fingerprint in the RPA Desktop Runner credential.` or `The browser server's certificate does not match ...` | The certificate changed, or something else answers at that address. | If you did not change the certificate on purpose, find out what did before you accept the new fingerprint. |
| A run is done, but the app was on an unexpected window at the end | Nothing checked the last window, so the run counted as done. | Record a last step that reads a value with F9, or only works in the expected window. The runner then asks the app to close and stops it after 3 seconds, so unsaved work is lost. |
| `policy_violation: the desktop runner is not allowed to start ErpDemo.exe. On the Windows machine, allow it: ...` | The policy does not allow the app. | Allow it (sections 7 and 8). `RpaPolicy.exe show` prints the policy. |
| `policy_violation: Step <n> (...): the target is a declared write control and needs write: true`, or `the key ... could reach a declared write control` | A step pressed a button or key the policy protects, and it was not ticked as a write when the bot was approved. | On the import form, leave **Bot file** empty, type the bot's name, choose **Sign the approved steps again, unchanged**, and tick that step. |
| `runner_unavailable: the desktop runner could not start ErpDemo.exe: it is not installed at the path the runner's policy names ...` | The app is not where the policy says. | Install the app there, or allow it at its real path. |
| `busy: the desktop runner is busy with another run` | One run at a time: another one held the runner longer than this run waited (45 s). | Run less often, or at other times. |
| `busy: No browser session of the browser service at wss://...:3000/ was free within the wait of 300 s (no_free_session).` | The browser here serves one session at a time, and another run held it for the whole **Wait for a Free Browser Session**. | Start fewer browser runs at once, or raise the wait (at most 600 seconds). |
| `Save as PDF needs headless Chromium` | The browser here shows a window. | Run Save as PDF on another browser ([n8n operator reference](../reference/operator.md#where-the-browser-runs)). |
| `Port 3000 is in use by <process>. Choose another with -RunnerPort or -BrowserPort.` | Another program holds the port. | Stop it, or install with another port. |
| `The browser files are not in ...` or `This install has the browser, and its files are not in ...` | The browser zip was not unpacked into the package folder. | Run `Get-Rpa.ps1 -WithBrowser`, or unpack `rpa-browser-windows-x64.zip` there with the `Expand-Archive` command the message gives, and run `Install-Rpa.ps1` again. To remove the browser instead, add `-NoBrowser`. |
| `... exists already. To install from it, run ...\Install-Rpa.ps1 with the same parameters` | `Get-Rpa.ps1` found the package folder of its version, for example after an uninstall. | Run that `Install-Rpa.ps1` with the same parameters. |
| `... holds another build of version ...` or `... holds a package of version ... with no record of the zip it was unpacked from ...` | The package folder of that version was unpacked from another zip, or by hand. `Get-Rpa.ps1` changed nothing. | Remove that folder, then run `Get-Rpa.ps1` again. |
| `rpa-runner was the bot user of an install with -Unattended. Uninstall-Rpa.ps1 removed the password stored for it ...` | An install with no sign-in mode, for the bot user an unattended install had, after `Uninstall-Rpa.ps1` without `-RemoveData`. Nobody knows the password the installer made. | Set a new password and add `-Unattended -UserPassword <it>` (with `-ControlUrl` and a token), then change the runner's certificate (section 10). Or uninstall with `-RemoveData`, remove the user and install again (new tokens and Connection Lines). Or add `-Unattended:$false` to have a person sign the user in. |
| `... can be changed by <account>. Unpack the package in a folder only you or administrators can change, and run it from there.` | The package folder is not protected. | Use `Get-Rpa.ps1`, which unpacks under `C:\Program Files`. |
| The script `cannot be loaded because running scripts is disabled on this system` | The execution policy. | Run `Set-ExecutionPolicy -Scope Process Bypass -Force` in that window first. |

Every error code a run can fail with is in [Errors](../reference/errors.md). For support, send the zip of `rpa diag`
(section 5). Report a problem on [GitHub issues](https://github.com/jb-n8n/n8n-nodes-rpa/issues) without tokens,
passwords or host names (not that zip: it names hosts and users), and security issues as [`SECURITY.md`](../../SECURITY.md) describes.

## 12. Download and check by hand

To check the package yourself before anything runs, download it on another machine with the
[GitHub CLI](https://cli.github.com/) signed in:

```powershell
$version = '<version>'
gh release download "desktop-v$version" --repo jb-n8n/n8n-nodes-rpa --pattern 'rpa-windows-x64.zip*' --pattern 'Get-Rpa.ps1'
foreach ($f in 'Get-Rpa.ps1', 'rpa-windows-x64.zip') { gh attestation verify $f --repo jb-n8n/n8n-nodes-rpa `
  --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref "refs/tags/desktop-v$version" }
```

`Get-Rpa.ps1` names the zip's SHA-256 and prints its own when it starts: compare that with `Get-FileHash Get-Rpa.ps1`
here. The attestation shows which workflow, tag and commit built each file. It does not show that the commit was
reviewed. Copy `rpa-windows-x64.zip`, `rpa-windows-x64.zip.sha256` and `Get-Rpa.ps1` to the Windows machine, then run
`.\Get-Rpa.ps1 -Zip .\rpa-windows-x64.zip` with your parameters: it checks the hash again and installs. For the
browser, download `rpa-browser-windows-x64.zip*` too, check it with the same `gh attestation verify` command, copy it
and its `.sha256` as well, and add `-WithBrowser -BrowserZip .\rpa-browser-windows-x64.zip`.
