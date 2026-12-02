# Installing RPA on a Windows machine

This page is for the administrator of the Windows machine the bots work on. It covers the install, how the bot user is
signed in, the `rpa` command, allowing apps, upgrades, changing tokens and certificates, and what to do when something
fails. For the short path from nothing to a running bot, follow [Your first Windows desktop bot](../guides/desktop-bot.md).

What the package puts on the machine:
- **The desktop runner** (`RpaRunner.exe`): it runs n8n's desktop steps in Windows apps, on `wss://<machine>:8765/rpa/v1`.
- **The browser**, only when you add it with `-WithBrowser`: Chromium behind a token check with its own certificate,
  on `wss://<machine>:3000`. It comes in a second zip, `rpa-browser-windows-x64.zip`.
- **The policy tool** (`RpaPolicy.exe`): with it an administrator decides which apps the runner may start.
- **The RPA Recorder** (`RpaRecorder.exe`, Start menu **RPA Recorder**): records a flow ([Record a bot](../guides/record-a-bot.md)).
- **ERP Demo**, a small sample app.

The runner (and the browser, when installed) runs in the Windows session of one user, the **bot user** (`rpa-runner`
by default). A Windows service cannot drive a desktop, so the bot user is signed in whenever a run works: on Windows
Server a service signs it in for each run ([section 4](#4-signing-in)).

**Who trusts whom.** Treat this machine as part of your n8n: whoever can use its RPA credentials in n8n can act on it
as the bot user, as with the robot machine of other RPA tools. Give the bot user only the access its work needs, and
limit who can reach its ports.

The package was tested on Windows Server 2022, and CI installs it on Windows Server 2025. Windows 10, Windows 11 and
Windows Server 2019 meet its requirements but were not tested. It is open source under the [MIT licence](../../LICENSE),
provided as is: try it on a machine you can rebuild first.

## 1. Before you start

- **Windows**: 64-bit Windows Server 2019 or later (Windows 10 1809 or later and Windows 11 work with `-AutoSignIn` or
  a person who signs in, not unattended).
- **Disk**: about 3.5 GB free on drive C.
- **An administrator account**, for the install and for every change to the policy.
- **The network path**: n8n must reach TCP port **8765** (the runner) on this machine, and **3000** with the browser.
  Note n8n's IP address as this machine sees it (for `-AllowFrom`), and open the port in any firewall between them
  (a cloud security group).
- **n8n** self-hosted, with the RPA node 0.2.0 or later.
- **Licences**: read [the licensing note](licensing.md) and settle with your licensing contact what Windows needs.

Run every command on this page in **Windows PowerShell 5.1 opened with "Run as administrator"** in your own
administrator session. Not PowerShell 7 (`pwsh`) and not "Windows PowerShell (x86)": the installer refuses both.

## 2. Install

```powershell
Set-Location $env:USERPROFILE\Downloads
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
Invoke-WebRequest -UseBasicParsing https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v<version>/Get-Rpa.ps1 -OutFile Get-Rpa.ps1
gh attestation verify Get-Rpa.ps1 --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v<version>
```

Run the script only when `gh` says the verification succeeded: it runs as administrator, and it holds the hash of each
zip. Without the GitHub CLI (signed in) here, check it on another machine ([section 12](#12-download-and-check-by-hand)) and copy it.

The release notes say whether the release is **code-signed**, and by which publisher: the subject of its certificate,
the SHA-256 of the root certificate it chains to, and its Artifact Signing identity. For a code-signed release, check
the signature of `Get-Rpa.ps1` before you run it:

```powershell
$s = Get-AuthenticodeSignature .\Get-Rpa.ps1; $s.Status; $s.SignerCertificate.Subject
```

Go on only when it prints `Valid` and the subject the release notes name. For a release that is not code-signed,
nothing shows who made the script but the attestation above. Then, for either:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>
```

The execution policy does not check the script for you: a file that `Invoke-WebRequest` or `gh` saved carries no mark
of the internet, so `RemoteSigned` runs it unchecked, and `AllSigned` has not been tested with the package. A changed
`Get-Rpa.ps1` or `Install-Rpa.ps1` cannot check itself either: the check above, or the attestation, is what shows
that the script is the release's. The `Get-Rpa.ps1` of a code-signed release passes its publisher on to the installer
(`-Publisher`, `-PublisherRoot`, `-PublisherIdentity`), which refuses the package unless every program, script and list
of files in it carries a valid signature of that publisher. Trusting the publisher at PowerShell's prompt with `A`
(Always run) would last a few days only, because Artifact Signing issues a new certificate every day; to allow only this
publisher's programs and scripts on a machine, use an AppLocker or Windows Defender Application Control (WDAC)
publisher rule.

Every package also holds lists of its files: `files.psd1` for the package's own files and `browser\files.psd1` for the
browser's, each with the SHA-256 of every file. The installer copies the package into a new folder below
`C:\Program Files\RPA package check`, which only administrators can change, checks the copy, installs from it, and
removes it, also when it refuses. It refuses the package when a file differs from its list, when a listed file is
missing, when a file or a folder is in no list, or when the package holds a link or junction. In a code-signed release
the programs and scripts (`.exe`, `.dll`, `.ps1`, `.psd1`, `.psm1`) and both lists carry the publisher's signature. The
other files cannot carry one, and are checked against the signed lists only: `rpa.cmd`, the `.json`, `.js` and `.mjs`
files, and every file below `browser\`. Of the browser's programs, `node.exe` carries the signature of the Node.js
project, and Chromium's (`chrome.exe`, `chrome-headless-shell.exe`) carry none: Chromium is not signed by its maker.
In a release that is not code-signed the lists are written and checked all the same, but they show only that nothing
was changed, added or removed since they were written, not who wrote them: whoever could change a file could write the
list again. The installer then says so, in the lines that start with `This package is not code-signed`. Only the hash
`Get-Rpa.ps1` holds and the attestation (section 12) show that such a package is the release's.

The installer records the version and the publisher of what it installs in `C:\Program Files\RPA Runner\install.json`.
Over an install of a code-signed package, it refuses a package that is not code-signed or is signed by another
publisher unless you give `-AllowPublisherChange`, and it refuses an older version than the one installed unless you
give `-AllowDowngrade`. An install made before 0.3.0 recorded no publisher, and takes any package. This is a check of
the installer you run: the installer of an older release does not make it.

The first line of the download above keeps the script out of `C:\Windows\system32`, where an administrator PowerShell
starts. `<version>` is the latest Windows release's, from the [Releases page](https://github.com/jb-n8n/n8n-nodes-rpa/releases) (tag
`desktop-v<version>`). `Get-Rpa.ps1` prints its own SHA-256 first. That value comes from the script itself, so it says
nothing about a copy you did not check first with `gh attestation verify`. It then downloads `rpa-windows-x64.zip` and
its `.sha256` from the release, compares the zip's SHA-256 with that file and with the one the script names, and checks
the build attestation with the GitHub CLI when `gh` is installed and signed in (without it, one line says so and gives
the command to check it elsewhere). It unpacks into `C:\Program Files\RPA package\<version>`, checks that only
administrators can change that folder, and starts `Install-Rpa.ps1` with the parameters you gave. A failed hash or
attestation check stops it before anything is unpacked; the check of the folder's access rules comes after the unpack,
before the installer starts. `-RequireAttestation` makes the attestation check mandatory, and `-Zip <path>` takes a
zip you downloaded already (with its `.sha256` beside it).

The install has no browser unless you add `-WithBrowser`. With it, `Get-Rpa.ps1` also downloads
`rpa-browser-windows-x64.zip` from the same release, checks it the same way, and unpacks it into the package folder
(with `-Zip`, give it with `-BrowserZip <path>`). To add the browser later, run the same `Get-Rpa.ps1` again with
`-WithBrowser`: it then gets and checks only the browser zip, unpacks it into the package folder's `rpa-windows-x64`
and starts the installer, when that folder holds the package of the same version, only administrators can change it,
and it has no browser yet. Otherwise it stops and says why. Without `Get-Rpa.ps1`, unpack the browser zip into the
`rpa-windows-x64` folder (`Expand-Archive <zip> -DestinationPath "<that folder>"`) and run `Install-Rpa.ps1 -WithBrowser`.

Each zip carries the licences of the software by others in it: `THIRD-PARTY-NOTICES.md` and the folder `licenses` in
the package, `browser\THIRD-PARTY-NOTICES.md` and `browser\licenses` in the browser zip. The installer copies them to
`C:\Program Files\RPA Runner` with the rest of each zip, and `-NoBrowser` removes the browser's with its files.

The installer lists what it will change and asks you to type `YES`. On Windows Server, a first install for a new bot
user with no sign-in mode is **unattended** (section 4), and the list starts with
`No sign-in mode was given, so this install is unattended (-Unattended): the default on Windows Server for a new bot user.`
Behind a NAT it then asks once for the name or address n8n can reach this machine at (`-Address` below).

The parameters (all of them work with `Get-Rpa.ps1` and `Install-Rpa.ps1`):

| Parameter | What it does |
|---|---|
| `-AllowFrom <IP address>[,<IP address>...]` | The firewall rules let in only these IP addresses (or ranges such as `10.0.0.0/24`; a host name is refused), normally the n8n host's. List every address of n8n's workers in queue mode. |
| `-AllowFromAnyAddress` | The rules let in any address, on Domain and Private networks. On a Public network (most cloud machines) add `-IncludePublicNetwork`. |
| `-NoFirewall` | Leave Windows Firewall alone. A first install needs one of these three. |
| `-Address <name or address>` | The name or address n8n reaches this machine at, for the Connection Lines. `rpa connection` and upgrades keep it. Without it, behind a NAT (this machine's address towards the one `-AllowFrom` address is private, and that address is not), the installer asks for it once after `YES`, and Enter keeps the private one. Not with `-Force` or `-Unattended`. |
| `-User <name>` | The bot user. Default `rpa-runner`, created as a standard user. An existing administrator is refused. |
| `-UserPassword <SecureString>` | A password for the bot user, for example `-UserPassword (Read-Host 'Password' -AsSecureString)`. Give one you keep if a person will ever sign in as the bot user. |
| `-Unattended`, `-IdleSeconds <n>` | Nobody signed in: a service signs the bot user in for each run and out `-IdleSeconds` (15) after it. Windows Server only. Given, it also keeps the installer from asking for the address and from offering the Connection Line with its token. |
| `-AutoSignIn` | Windows keeps the bot user signed in. |
| `-RunnerPort`, `-BrowserPort` | Other ports than 8765 and 3000. |
| `-WithBrowser` | Add the browser (see [Who can reach the ports](#who-can-reach-the-ports)). It needs the browser zip. |
| `-NoBrowser` | No browser, which is the default. On an install that has the browser, it removes the browser. |
| `-Publisher '<subject>'` | Require that every program, script and list of the package is code-signed by this publisher (the subject the release notes write), whatever the package says about itself. The `Get-Rpa.ps1` of a code-signed release gives it by itself; give it, with `-PublisherIdentity`, to `Install-Rpa.ps1` when you run that from a package you unpacked ([section 12](#12-download-and-check-by-hand)). |
| `-PublisherRoot <SHA-256>`, `-PublisherIdentity <OID>` | With `-Publisher`: the root certificate the signatures must chain to (Artifact Signing's by default) and the Artifact Signing identity they must carry, as the release notes write them. Under Artifact Signing's root `-PublisherIdentity` is required: every Artifact Signing account shares that root, and the identity, not the subject, names the account. With another root (a package signed again with a certificate of your own) it may be left out. |
| `-AllowDowngrade` | Install a package of an older version than the installed one. |
| `-AllowPublisherChange` | Install a package that is not code-signed, or is signed by another publisher, over an install of a code-signed one. |
| `-Force` | Do not ask, and upgrade even while a run is going on. |

**When n8n cannot reach this machine** (a NAT, a home or office network, another cloud): install with `-NoFirewall`
and follow [When n8n cannot reach this machine](#when-n8n-cannot-reach-this-machine).

At the end it prints `RPA is installed.`, what is installed and `Next:`; where everything is goes to `install.log` in
the install folder. After an unattended install, `y` at its last question prints the Connection Line with its token (section 6).

## 3. What the install changes

- **Programs** in `C:\Program Files\RPA Runner` (only administrators can change them): `runner\`, `recorder\`,
  `scripts\`, `erp-demo\`, `rpa.cmd`, the uninstaller, and `install.json` with the install's parameters.
- **Data** in `C:\ProgramData\RPA Runner`: `policy.json` (allows no app yet), the runner's token `token`, the
  certificate the runner makes at its first start, `logs\`, `policy-backups\` and `policy-changes\`.
- **The bot user**, when it did not exist: a local standard user.
- **A scheduled task**, `\RPA\RPA Runner`: it starts the runner at the bot user's sign-in, and again within 10 s after it exits.
- **A firewall rule**, `RPA-Runner-In` (not with `-NoFirewall`). Nothing else in the firewall changes.
- **A Start menu entry** for all users, **RPA Recorder**. With `-Unattended` or `-AutoSignIn`: what section 4 lists.
- With `-WithBrowser`, also: `browser\` in the programs, the token `browser-token` and the browser's certificate in the
  data, the task `\RPA\RPA Browser` and the firewall rule `RPA-Browser-In` for port 3000.

### Who can reach the ports

The runner and the browser accept anyone who can reach their port and has their token. With the runner's token, a
caller drives the apps the policy allows. With the browser's token, a caller acts as the bot user through the browser:
it can open any address this machine reaches and read any file the bot user can read, the runner's token included.
The runner's policy does not limit that. So add the browser only when your bots need a browser on this machine (a site
only this machine reaches). Otherwise keep the default and run the browser elsewhere. Either way, use `-AllowFrom`.

n8n opens the connection to this machine, and the machine never dials out to n8n. So n8n must be able to reach the
runner's port: a firewall rule for n8n's address, and the address n8n reaches it at in the Connection Line (the
installer's `-Address` or its question, or `rpa connection -Address`).

With nobody signed in, any connection that reaches the runner's port makes the supervisor sign the bot user in, before
the token is checked. Without the token nothing runs. Give `-AllowFrom` only n8n's address, so nothing else causes a sign-in.

### When n8n cannot reach this machine

When this machine is behind a NAT (a router that shares one public address) or in a network n8n has no route into,
carry n8n's connection through a tunnel (a connection that carries other connections inside it) or a private network
that both machines join. The product does not run one. Any tunnel or private network works when these hold:

- **This machine listens, n8n connects.** The listening end on n8n's side is an address n8n can open, on the runner's
  port (8765, and 3000 for the browser), because the Connection Line carries the port. It leads to that port here.
- **The line names that address**: install with `-Address <that address>`, which `rpa connection` keeps using, or
  print the line with `rpa connection -ShowTokens -Address <that address>` (section 6).
- **Only n8n reaches the listening end.** Any connection there makes the supervisor sign the bot user in.
- **It stays up.** Runs fail `runner_unavailable` while it is down.

On a private network (a WireGuard network, a VPN, two cloud networks joined), install with
`-AllowFrom <n8n's IP address on it>`. The line then carries this machine's address on it, which `-Address` can change.

The connection inside stays encrypted (TLS) from n8n to the runner: n8n checks the runner's certificate fingerprint
before it sends the token. Whoever runs the tunnel or the network sees that the two machines talk, when and how much,
but not the token, the steps or the values. They can stop or delay the connection.

**A widely used way: an SSH tunnel from this machine to n8n's host.** This machine opens an SSH connection to the
machine n8n runs on and has it listen on `127.0.0.1:8765` there, for the runner here. You need an OpenSSH server on
n8n's host and the OpenSSH client on Windows (`ssh.exe`, an optional feature of Windows Server 2019 and later). For n8n
in a container, use the host's Docker bridge address (often `172.17.0.1`) for `127.0.0.1` below, and add `GatewayPorts
clientspecified` to the `Match` block.

1. Install RPA with `-NoFirewall`: the tunnel's connections arrive from this machine itself, so no port opens.
2. On n8n's host, add the user (`sudo useradd -m -s /usr/sbin/nologin rpa-tunnel`), append this to
   `/etc/ssh/sshd_config`, check it with `sudo sshd -t` and reload the SSH server. The user may only listen on that port:

   ```text
   Match User rpa-tunnel
       AllowTcpForwarding remote
       PermitListen 127.0.0.1:8765
       PermitTTY no
       X11Forwarding no
       ForceCommand /bin/false
   ```

3. On Windows, in the administrator PowerShell, add the client if `Get-WindowsCapability -Online -Name OpenSSH.Client*`
   does not say `Installed`, make a key that only administrators and SYSTEM can read, and connect once by hand:

   ```powershell
   Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0
   $dir = "$env:ProgramData\rpa-tunnel"; New-Item -ItemType Directory -Force $dir | Out-Null
   icacls $dir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F'
   ssh-keygen -t ed25519 -N '""' -f "$dir\id_ed25519"
   $arg = "-N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o UserKnownHostsFile=""$dir\known_hosts"" -i ""$dir\id_ed25519"" -R 127.0.0.1:8765:127.0.0.1:8765 rpa-tunnel@<n8n host>"
   ```

   Put the line in `$dir\id_ed25519.pub` into `/home/rpa-tunnel/.ssh/authorized_keys` on n8n's host (folder mode 700,
   file 600, both owned by `rpa-tunnel`). Then run `Start-Process -NoNewWindow -Wait ssh.exe $arg`, check that the host
   key it shows is the server's, type `yes`, and stop it with Ctrl+C.
4. Keep it up with a task that SYSTEM runs at start-up and every minute (a second copy does not start while one runs):

   ```powershell
   $triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)))
   Register-ScheduledTask -TaskPath '\RPA Tunnel\' -TaskName 'RPA Tunnel' -User 'SYSTEM' -Trigger $triggers -Action (New-ScheduledTaskAction -Execute "$env:WINDIR\System32\OpenSSH\ssh.exe" -Argument "-o BatchMode=yes $arg") -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew)
   ```

5. Print the line with `rpa connection -ShowTokens -Address 127.0.0.1` and paste it into n8n. For the browser
   (`-WithBrowser`), add `PermitListen 127.0.0.1:3000` and `-R 127.0.0.1:3000:127.0.0.1:3000` the same way.

## 4. Signing in

The runner drives apps only while the bot user's desktop is signed in and unlocked. On a locked or disconnected desktop
a run fails `runner_unavailable` and says which. There are three ways:

| Mode | How | For |
|---|---|---|
| **Unattended** (`-Unattended`) | A service signs the bot user in when n8n connects, and out after the idle time. Nobody stays signed in. | Windows Server 2019 or later. The default for a new bot user there. |
| **Automatic sign-in** (`-AutoSignIn`) | Windows signs the bot user in at every start and keeps the desktop unlocked. | Windows 10 and 11, or a machine whose console is protected. |
| **By hand** (`-UserPassword` only) | A person signs the bot user in and leaves the session open. | Trying it out. |

### Running with nobody signed in

The **RPA Supervisor** service (`runner\RpaSupervisor.exe`, as SYSTEM) listens on the runner's port, and on the
browser's when the browser is installed. When n8n connects, it signs the bot user in through a Remote Desktop
connection from the machine to itself, waits until the runner listens, and passes the connection through unchanged:
TLS, the token and the n8n credentials stay as they are. A run after a quiet time waits about 5 to 20 seconds for the
sign-in. The node waits up to 60 seconds, and tries once more when the connection drops during the TLS handshake. The
bot user must be a local user.

What it changes:
- the bot user joins **Remote Desktop Users**,
- Remote Desktop is turned on when it is off (the registry value only, no firewall rule),
- the bot user's password is stored in the LSA secret `L$RpaRunnerBotPassword`, which SYSTEM and administrators can read,
- the runner (and the browser) listen on `127.0.0.1` at their port + 10000.

A bot user the installer creates gets a random password nobody knows. `Uninstall-Rpa.ps1`, or an install with
`-Unattended:$false`, undoes these changes. After `Uninstall-Rpa.ps1` without `-RemoveData` the stored password is
gone: [section 9](#9-upgrade-and-uninstall) says how to install again.

- **While someone is signed in as the bot user, runs are refused.** Record and inspect as an administrator.
- **A new password set by an administrator** makes the runner unable to read its certificate. Store the new password
  with `-Unattended -UserPassword (...)`, remove the runner's certificate (section 10), and put the new fingerprint into
  n8n. Data the bot user's programs protect with the old password (an authenticator app's codes) is lost.
- **Anything that connects to the ports**, a health check or a port scanner too, makes the supervisor sign the bot user in.
- Windows Server allows two remote sessions without the Remote Desktop Session Host role, so one administrator can
  connect during a run. Whether the bot user's session needs client access licences: [the licensing note](licensing.md#remote-desktop-to-windows-server).

### Automatic sign-in and signing in by hand

`-AutoSignIn` stores the bot user's password where Windows keeps it for automatic sign-in (the LSA secret
`DefaultPassword`), turns off the lock screen, the idle lock, sleep and the screen saver, and restarts nothing: restart
the machine afterwards. Anyone who can reach the machine's screen or console gets the bot user's desktop. Moving
between `-AutoSignIn` and `-Unattended` keeps the password.

By hand: sign in as the bot user at the console and leave the session open. Disconnecting a Remote Desktop session
locks it: hand it back with `tscon <ID> /dest:console` (the ID from `query session`) before you close the window.

### Setting up an app as the bot user

An app that needs setting up in the bot user's own profile (an account in an authenticator app, a first-run wizard) is
set up once, signed in as the bot user, after it is installed for all users ([section 8](#8-allow-your-own-app)). With
automatic sign-in, do it on the console, which shows the bot user's desktop. Unattended, install with a password you
keep in your password manager (whoever knows it can act as the bot user):
`$pw = Read-Host 'Password' -AsSecureString; .\Get-Rpa.ps1 -AllowFrom <n8n's IP address> -Unattended -UserPassword $pw`. Then:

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

The installer checks the password and stores it for the supervisor. Paste the line of `rpa connection -ShowTokens` into
the RPA Desktop Runner credential (new fingerprint, same token).

## 5. The rpa command

`C:\Program Files\RPA Runner\rpa.cmd` (not on PATH: type the full path) runs in an administrator PowerShell:

| Command | What it does |
|---|---|
| `& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens` | Prints the Connection Lines for n8n, with the tokens. Without `-ShowTokens` the tokens are hidden. Add `-Address <name or address>` for another address than the one section 6 describes. |
| `& "C:\Program Files\RPA Runner\rpa.cmd" status` | Whether the runner (and the browser) listen, the mode, the bot user's sessions, and in unattended mode the supervisor and its last failure. No secrets. |
| `& "C:\Program Files\RPA Runner\rpa.cmd" policy apply <file>` | Applies a policy change file. The tool copies the file into `policy-changes\`, shows what it changes, and asks `Apply these changes? [y/N]`. |

Do administrator work from an administrator's own session (a second Remote Desktop session on Windows Server, or a
remote shell), not with "Run as administrator" on the bot user's desktop, which the bots' programs share. Where your
shell cannot answer the policy tool's question, it writes nothing: run it in an administrator's desktop session.

## 6. Connect n8n

Run `rpa connection -ShowTokens` (section 5). It prints a line for the credential's **Connection Line** field:

- `rpa-runner://<address>:8765/rpa/v1#token=<token>&fingerprint=<64 hex digits>`

Its address is the one the installer was given (`-Address`, or your answer to its question behind a NAT), else the one
this machine has towards n8n when `-AllowFrom` named one address, else the computer's name. The command says which. If
n8n reaches this machine by another name or address, add `-Address <that name or address>`.

Paste the line into the setup command ([step 2 of the desktop bot guide](../guides/desktop-bot.md#2-set-up-n8n-with-one-command)),
which makes the **RPA Desktop Runner** credential and tests the machine, or create that credential in n8n and paste it
there. For a second machine, run the setup command again with that machine's line: it asks whether the line is another
machine, which gets a credential of its own, or a new line for the one you have. n8n tests the
credential when you open or save it: the window says `Connection tested successfully`. n8n checks the certificate's
fingerprint before it sends the token. The test succeeds on a locked desktop too: only a run shows that.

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

Install the app for all users under `C:\Program Files` (the runner refuses an app at a path the bot user could change).
The recorder's **Allow this app…** allows the app it recorded, and protects the buttons it clicked that save or send (below). By hand:

```powershell
& "C:\Program Files\RPA Runner\runner\RpaPolicy.exe" allow-app "C:\Program Files\Your App\YourApp.exe" --pin-hash
```

`--pin-hash` pins the file's SHA-256: after an app update, run it again. Give the app's real path on a local drive.

**Protect the writes.** Until an app's write controls and keys are in the policy, the runner gates no write in it.
**Allow this app…** proposes, in the same question, the buttons the recording clicked that have an automation id and
that the review page ticks as writes to start with (those that save, post or submit). It leaves out a dialog's standard
buttons (ids 1 to 11, and `CommandButton_1` to `CommandButton_11` in a task dialog such as Confirm Save As) and
proposes no keys. By hand, list such buttons (`writeControls`, by `automationId`) and the keys that save (`gatedKeys`)
in a change file like the sample's, and apply it with `rpa policy apply`. A step may then press them, or any key but
Tab, arrows, Home, End, PageUp, PageDown and Escape while a window that holds such a button is open, only when it was
marked as a write on approval. For an app the policy allowed already, the question says that its bots approved earlier
stop there unless that step was ticked: sign each such bot again on the import form with the step ticked.

**A web view app with a Copy button** (such as an authenticator app) also needs its web view runtime as a helper
process and clipboard reads:

```json
{
  "helperProcesses": [
    { "exe": "msedgewebview2.exe", "pathPattern": "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\*\\msedgewebview2.exe" }
  ],
  "clipboardRead": true
}
```

A change only adds. To remove an entry, edit `C:\ProgramData\RPA Runner\policy.json` as an administrator, then end
`RpaRunner.exe` if it runs (`Stop-Process -Name RpaRunner -Force -ErrorAction SilentlyContinue`: it starts again within
10 seconds; in unattended mode with nobody signed in it does not run, and the next sign-in reads the new policy) and
check with `RpaPolicy.exe show`. [`desktop/README.md`](../../desktop/README.md#changing-the-policy) describes every field.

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
`-WithBrowser`: remove that folder, then run it again. The installer checks the new package against its lists of files,
and its signatures for a code-signed release, as for a first install; it refuses an older version, or another
publisher than the installed one's, unless you say so (section 2).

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
Run from a package folder, the uninstaller checks that package as the installer does (its lists of files, and its
signatures for a code-signed release) before it loads anything from it. Remove the user with
`Remove-LocalUser rpa-runner` when you no longer need it.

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

Then run `rpa connection -ShowTokens` and paste the new lines into the n8n credentials. Until n8n has them, runs fail
with a refused token or a fingerprint mismatch.

The installer writes tokens of 48 characters. A token you write into either file yourself must be at least 32
characters long, with no spaces: the runner and the browser refuse to start with a shorter one.

## 11. When something fails

Start with `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Logs are in `C:\ProgramData\RPA Runner\logs`
(`runner-<date>.log`, `runner.out.log`, `browser.err.log`, `start-runner.log`) and, for the supervisor, in
`C:\ProgramData\RPA Runner\supervisor\supervisor.log`.

| What you see | What it means | What to do |
|---|---|---|
| `runner_unavailable: Could not connect to the desktop runner at ... Is it running, and is the port open?` | n8n cannot reach the runner, or the supervisor could not sign the bot user in. | Run it again once. Then `rpa status`: is the runner listening, and what is the supervisor's last failure? Check the firewall rule (`Get-NetFirewallRule -Name RPA-Runner-In \| Get-NetFirewallAddressFilter`) and the network path. |
| `rpa status` says `Supervisor's last failure: UserSignedIn: ...` | Someone is signed in as the bot user. | Sign that session out. |
| `WrongPassword: ...` or `PasswordExpired: ...`, and `sign-ins are blocked until the service is restarted` | The stored password is wrong or expired. The supervisor stops trying so it does not lock the account. | Give the bot user a password that does not expire, store it with `Install-Rpa.ps1 -Unattended -UserPassword (...)`, then change the runner's certificate (section 10). |
| `Nothing listened on 127.0.0.1:18765 within 90 s ...` | The runner did not start in the bot user's session. | Read `logs\runner.out.log`. `cannot read the runner certificate` there means the bot user's password was changed: remove the certificate (section 10). |
| `runner_unavailable: the desktop runner's Windows session is locked ...` | The bot user's desktop is locked or disconnected (signed-in modes). | Sign in again, or hand the session back to the console (section 4). |
| `The desktop runner at ... refused the token.` or `The browser server at ... refused the token.` | The token in n8n is not the machine's. | Paste the Connection Line again (section 6). |
| `... presented a certificate with fingerprint ..., which is not the fingerprint in the RPA Desktop Runner credential.` or `The browser server's certificate does not match ...` | The certificate changed, or something else answers at that address. | If you did not change the certificate on purpose, find out what did before you accept the new fingerprint. |
| A run is done, but the app was on an unexpected window at the end | Nothing checked the last window, so the run counted as done. | Record a last step that reads a value with F9, or only works in the expected window. The runner then asks the app to close and stops it after 3 seconds, so unsaved work is lost. |
| `policy_violation: the desktop runner is not allowed to start ErpDemo.exe. On the Windows machine, allow it: ...` | The policy does not allow the app. | Allow it (sections 7 and 8). `RpaPolicy.exe show` prints the policy. |
| `policy_violation: Step <n> (...): the target is a declared write control and needs write: true`, or `the key ... could reach a declared write control` | A step pressed a button or key the policy protects, and it was not ticked as a write when the bot was approved. | On the import form, leave **Bot file** empty, type the bot's name, choose **Sign the approved steps again, unchanged**, and tick that step. |
| `runner_unavailable: the desktop runner could not start ErpDemo.exe: it is not installed at the path the runner's policy names ...` | The app is not where the policy says. | Install the app there, or allow it at its real path. |
| `busy: the desktop runner is busy with another run` | One run at a time: another one held the runner longer than this run waited (45 s). | Run less often, or at other times. |
| `The browser service at wss://...:3000/ had no free browser session for 60 s.` | The browser here serves one session at a time. | Start fewer browser runs at once. |
| `Save as PDF needs headless Chromium` | The browser here shows a window. | Run Save as PDF on another browser ([Operator guide](../reference/operator.md#where-the-browser-runs)). |
| `Port 3000 is in use by <process>. Choose another with -RunnerPort or -BrowserPort.` | Another program holds the port. | Stop it, or install with another port. |
| `The browser files are not in ...` or `This install has the browser, and its files are not in ...` | The browser zip was not unpacked into the package folder. | Run `Get-Rpa.ps1 -WithBrowser`, or unpack `rpa-browser-windows-x64.zip` there with the `Expand-Archive` command the message gives, and run `Install-Rpa.ps1` again. To remove the browser instead, add `-NoBrowser`. |
| `... exists already. To install from it, run ...\Install-Rpa.ps1 with the same parameters` | `Get-Rpa.ps1` found the package folder of its version, for example after an uninstall. | Run that `Install-Rpa.ps1` with the same parameters. |
| `... holds another build of version ...` or `... holds a package of version ... with no record of the zip it was unpacked from ...` | The package folder of that version was unpacked from another zip, or by hand. `Get-Rpa.ps1` changed nothing. | Remove that folder, then run `Get-Rpa.ps1` again. |
| `rpa-runner was the bot user of an install with -Unattended. Uninstall-Rpa.ps1 removed the password stored for it ...` | An install with no sign-in mode, for the bot user an unattended install had, after `Uninstall-Rpa.ps1` without `-RemoveData`. Nobody knows the password the installer made. | Set a new password and add `-Unattended -UserPassword <it>`, then change the runner's certificate (section 10). Or uninstall with `-RemoveData`, remove the user and install again (new tokens and Connection Lines). Or add `-Unattended:$false` to have a person sign the user in. |
| `... can be changed by <account>. Unpack the package in a folder only you or administrators can change, and run it from there.` | The package folder is not protected. | Use `Get-Rpa.ps1`, which unpacks under `C:\Program Files`. |
| The script `cannot be loaded because running scripts is disabled on this system` | The execution policy. | Check the script (section 2), then run `Set-ExecutionPolicy -Scope Process Bypass -Force` in that window. |
| `-Publisher names ..., and this Get-Rpa.ps1 is for a release signed by ...` (or `-PublisherRoot is ...`, `-PublisherIdentity is ...`) | `Get-Rpa.ps1` was given another publisher than its release's. Nothing was downloaded. | Leave the parameter out, or use the `Get-Rpa.ps1` of the release you mean. |
| `Run Install-Rpa.ps1 from the unpacked package, not from the install directory.` | The installer was started from `C:\Program Files\RPA Runner`. | Run it from the package folder. |

### The package check

Before it loads anything from a package, the installer (and the uninstaller run from a package) checks the package's
`release.json`, its signatures and its lists of files, and says why it refuses; it then changes nothing. In the texts
below, `<1>`, `<2>` and `<3>` stand for the file, publisher or version each names, `{again}` for the text of `Again`,
and `{guide}` for this guide's address. Only `Changed` means that a signed file was changed after it was signed.

The publisher every signature must be of is the one `-Publisher`, `-PublisherRoot` and `-PublisherIdentity` name (as
`Get-Rpa.ps1` gives them), else the one the installer itself is signed by, else the one the package's `release.json`
names. The last shows only that the package is consistent with itself, not who made it: whoever can change the
package can change `release.json`. Nothing from `release.json` completes a publisher given from outside the package.

| Text | What you see | What it means | What to do |
|---|---|---|---|
| `NotSigned` | <1> is not code-signed, and every program, script and list of files of this package must carry a signature of <2>. {again} | A program, script or list of a code-signed package has no signature: it was replaced or added. | Do not install it. Get the zip again and check it. |
| `OtherPublisher` | <1> is signed by <2>, not by <3>. {again} | A file is signed by another publisher than the release's. Both are named. | Do not install it. Get the zip again and check it. |
| `Changed` | <1> is not what was signed (its content does not match its signature): it was changed after it was signed. {again} | A signed file's content does not match its signature: it was changed after it was signed. | Do not install it. Get the zip again and check it. |
| `Untrusted` | The signature of <1> cannot be traced to a root certificate this machine trusts (<2>). A machine without internet access needs the root certificate of the publisher in its Trusted Root Certification Authorities ({guide}#code-signing-on-a-machine-without-internet-access). Then run the installer again. | Windows cannot trace the signature to a trusted root certificate: often a machine without internet access, which cannot update its roots. | Import the root certificate ([below](#code-signing-on-a-machine-without-internet-access)) and run the installer again. |
| `Unreadable` | <1> could not be read (<2>). Another program, often an antivirus scanner, may hold it open: wait a moment and run the installer again. | A file could not be opened, often because an antivirus scanner holds it. | Wait a moment and run the installer again. |
| `NoTimestamp` | <1> is signed without a timestamp: its signature would stop being valid when the signing certificate expires (Artifact Signing's last three days). | A signature has no timestamp (the build's own check; a release has none such). | Sign again with a timestamp. |
| `HashDiffers` | <1> is not the file the package's list names (its SHA-256 differs): it was changed after the package was built. {again} | A file is not the one the list names: changed after the build. For a file that cannot carry a signature (`rpa.cmd`, `.json`, `.js`, `.mjs`, everything below `browser\`) this is its only check. | Do not install it. Get the zip again and check it. |
| `Unlisted` | <1> is in no list of the package's files: it was added after the package was built. {again} | A file was added to the package folder after the build. | Unpack the zip again into an empty folder. |
| `FolderUnlisted` | <1> is a folder no list of the package's files names a file in: it was added after the package was built. {again} | A folder was added to the package folder after the build. | Unpack the zip again into an empty folder. |
| `ListedMissing` | <1> is missing, and the package's list names it: the package is not complete. {again} | A file the list names is missing. | Unpack the zip again into an empty folder. |
| `Link` | <1> is a link or junction, and a package holds none. {again} | The package holds a link or junction. | Unpack the zip again into an empty folder. |
| `ListMissing` | <1> is missing. A package of version 0.2.0 or earlier has no lists of its files: install it with the Install-Rpa.ps1 that came in its own zip. Otherwise the list was removed after the package was built. {again} | A list of the package's files is missing: a package of 0.2.0 or earlier, or a list removed. | Use the `Install-Rpa.ps1` of the package's own zip; otherwise get the zip again. |
| `ListBad` | <1> is not a list of the package's files in the form the build writes. {again} | A list is not in the form the build writes, or names a file of the other part or itself. | Get the zip again and check it. |
| `ListVersion` | <1> is the list of version <2>, and the package is version <3>: its files come from another release. Unpack the zip of the same release into the package folder. | The browser zip of another release was unpacked into the package folder. | Unpack the browser zip of the same release. |
| `ReleaseMissing` | <1> is missing. A package of version 0.2.0 or earlier has none: install it with the Install-Rpa.ps1 that came in its own zip. Otherwise the file was removed after the package was built. {again} | The package has no `release.json`: it is of 0.2.0 or earlier, or the file was removed. | Use the `Install-Rpa.ps1` of the package's own zip; otherwise get the zip again. |
| `ReleaseBad` | <1> does not say whether the package is code-signed in the form the build writes (version, signed, and for a signed package its publisher). {again} | `release.json` is not in the form the build writes. | Get the zip again and check it. |
| `ReleaseVersion` | <1> is the record of version <2>, and the package's VERSION says <3>: the two come from different builds. {again} | `release.json` and `VERSION` come from different builds. | Get the zip again and check it. |
| `ReleaseOther` | release.json says the package is signed by <1>, and <2> names <3>. Use the Get-Rpa.ps1, or the -Publisher, of the release you install. If they are that release's, release.json was changed after the build. {again} | `release.json` names another publisher than `-Publisher`, `Get-Rpa.ps1` or the installer's own signature. | Use the `Get-Rpa.ps1` or `-Publisher` of the release you install; otherwise get the zip again. |
| `UnsignedGiven` | -Publisher names <1>, and release.json says this package is not code-signed. Most often the release is one that is not code-signed: run the installer without -Publisher. If its release notes say it is code-signed, release.json was changed after the build. {again} | `-Publisher` was given for a package that is not code-signed. | For a release that is not code-signed, run without `-Publisher`. If its notes say it is signed, get the zip again. |
| `UnsignedSelf` | <1> is signed by <2>, and release.json says this package is not code-signed. Most often a script of a signed release is run on a package of another release: run the one that came in the package's own zip. Otherwise release.json was changed after the build. {again} | A signed script runs on a package whose `release.json` says it is not code-signed: often the script of another release. | Run the script that came in the package's own zip; otherwise get the zip again. |
| `SelfOther` | <1> is signed by <2>, and -Publisher names <3>. Run the installer of the release that -Publisher names, or leave -Publisher out. | The installer is signed by another publisher than `-Publisher` (or `-PublisherRoot`, `-PublisherIdentity`) names. | Run the installer of the release you mean, or leave `-Publisher` out. |
| `RootBad` | -PublisherRoot is <1>, not the SHA-256 of a certificate (64 hexadecimal digits). | `-PublisherRoot` is not a SHA-256. | Give the root certificate's SHA-256 as the release notes write it, or leave it out. |
| `IdentityBad` | -PublisherIdentity is <1>, not an Artifact Signing identity (an OID that starts with 1.3.6.1.4.1.311.97.). | `-PublisherIdentity` is not an Artifact Signing identity. | Give the identity as the release notes write it, or leave it out. |
| `IdentityNeeded` | -Publisher names <1> under the Artifact Signing root, which every Artifact Signing account shares: give -PublisherIdentity too, as the release notes write it. | `-Publisher` was given without `-PublisherIdentity` under Artifact Signing's root, where another account could have a certificate with the same subject. Nothing of the package was read. | Give `-PublisherIdentity` as the release notes write it. |
| `Downgrade` | RPA <1> is installed, and this package is version <2>: installing it goes back to an older version. To do that on purpose, run the installer again with -AllowDowngrade. | The package is older than the installed version. | Install the newer release, or give `-AllowDowngrade` to go back on purpose. |
| `PublisherChange` | The installed RPA <1> is signed by <2>, and this package <3>. To install it all the same, run the installer again with -AllowPublisherChange. | The installed version came from a code-signed package, and this one is not signed or is another publisher's. | Install a package of the same publisher, or give `-AllowPublisherChange` when you mean to change. |
| `Again` | Unpack the package again from its zip, after you check the zip ({guide}#12-download-and-check-by-hand). | Not a refusal: the end of the refusals that `{again}` stands for. `{guide}` stands for this guide's address. | Unpack the zip again into an empty folder, after you check it (section 12), or run `Get-Rpa.ps1` again. |

### Code signing on a machine without internet access

Windows downloads the root certificates it trusts when it first needs them. A machine that cannot reach Windows Update
may lack the root of Artifact Signing's certificates, and then refuses every signature (`Untrusted`). Import it from a
machine with internet access: download
[Microsoft Identity Verification Root Certificate Authority 2020](https://www.microsoft.com/pkiops/certs/microsoft%20identity%20verification%20root%20certificate%20authority%202020.crt)
(from [Microsoft's PKI repository](https://www.microsoft.com/pkiops/docs/repository.htm)), check that its SHA-256 is
`5367F20C7ADE0E2BCA790915056D086B720C33C1FA2A2661ACF787E3292E1270` (the root certificate the release notes name), copy
it to the machine, and import it in an administrator PowerShell:

```powershell
(Get-FileHash -Algorithm SHA256 '.\microsoft identity verification root certificate authority 2020.crt').Hash
Import-Certificate -FilePath '.\microsoft identity verification root certificate authority 2020.crt' -CertStoreLocation Cert:\LocalMachine\Root
```

Every error code a run can fail with is in [Errors](../reference/errors.md). Report a problem on
[GitHub issues](https://github.com/jb-n8n/n8n-nodes-rpa/issues) without tokens, passwords or host names, and security
issues as [`SECURITY.md`](../../SECURITY.md) describes.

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
here. For a code-signed release, check its signature on Windows as section 2 says. The attestation shows which
workflow, tag and commit built each file. It does not show that the commit was reviewed. Copy `rpa-windows-x64.zip`,
`rpa-windows-x64.zip.sha256` and `Get-Rpa.ps1` to the Windows machine, then run `.\Get-Rpa.ps1 -Zip .\rpa-windows-x64.zip -AllowFrom <n8n's IP address>`: it checks the hash again and installs. For the
browser, download `rpa-browser-windows-x64.zip*` too, check it with the same `gh attestation verify` command, copy it
and its `.sha256` as well, and add `-WithBrowser -BrowserZip .\rpa-browser-windows-x64.zip`.

To run `Install-Rpa.ps1` from a zip you unpacked by hand (into a folder only administrators can change), check its
signature first, for a code-signed release, and give the publisher the release notes name:

```powershell
$s = Get-AuthenticodeSignature .\Install-Rpa.ps1; $s.Status; $s.SignerCertificate.Subject
.\Install-Rpa.ps1 -Publisher '<subject>' -PublisherIdentity '<identity>' -AllowFrom <n8n's IP address>
```
