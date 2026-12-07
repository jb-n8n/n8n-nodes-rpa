# Domain bot users and new passwords

**For:** the Windows administrator whose bot user is a domain user. **What:** what the installer grants and takes back for a domain user, what the domain must allow, and how `rpa set-password` brings a new password.

The bot user can be a user of your Active Directory domain instead of a local user of the machine. This page says what
the installer grants such a user and takes back, what the domain must allow, and how a new password of the bot user,
local or domain, reaches the machine with `rpa set-password`. The rest of the install is the same as in the
[Windows guide](windows.md).

## 1. Install for a domain user

Create the user in your directory first, as a standard user: not a member of the machine's Administrators, also not
through a domain group. Then install with the domain's short (NetBIOS) name and the user's logon name, `DOMAIN\name`.
`name@domain` is not taken.

```powershell
$pw = Read-Host 'Password of CORP\rpa-bot' -AsSecureString
.\Get-Rpa.ps1 -User 'CORP\rpa-bot' -Unattended -UserPassword $pw -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt
```

- **Windows Server, through RPA Control** (the way above): `-Unattended`. The RPA Supervisor signs `CORP\rpa-bot` in for
  each run, with the password stored for it. The machine dials out, so it takes no `-AllowFrom`. The token and the
  address: [Windows guide](windows.md#through-rpa-control).
- **Directly** (one machine on n8n's network, any supported Windows): leave out `-ControlUrl` and the token, add
  `-AllowFrom <n8n's IP address>`, and use `-AutoSignIn` instead of `-Unattended`. Unattended needs RPA Control, so a
  direct install is for a signed-in bot user. Windows signs `CORP\rpa-bot` in at every start and keeps the desktop
  unlocked. A logon message your domain's policy shows before sign-in stops automatic sign-in.

The installer checks the password once with Windows before it stores it, and refuses a user that does not exist or is
an administrator. It never creates, changes or removes a domain user, and never sets its password.

## 2. What the install grants, and what the uninstall takes back

| Granted on this machine | Taken back |
|---|---|
| Membership in the local group **Remote Desktop Users**, when the user is not a member already (directly or through a domain group). Recorded in `install.json` by the user's SID. | `Uninstall-Rpa.ps1` removes that membership, and only when this installer added it. |
| Access to `C:\ProgramData\RPA Runner` (the runner's token, its certificate, the logs). | The folder and its access rules go with `Uninstall-Rpa.ps1 -RemoveData`. |
| The scheduled tasks that start the runner (and the browser) at the user's sign-in. | `Uninstall-Rpa.ps1` removes them. |
| The password, in the LSA secret the RPA Supervisor reads (`-Unattended`) or the one Windows reads for automatic sign-in (`-AutoSignIn`). | `Uninstall-Rpa.ps1` removes it, and turns automatic sign-in off. |

Nothing else: no membership in Administrators or any other group, no change to the account in the directory, no new
service, port or account beyond what the [Windows guide](windows.md#3-what-the-install-changes) lists. The profile
Windows makes at the user's first sign-in (`C:\Users\rpa-bot`) stays.

## 3. What the domain must allow

- **Remote Desktop sign-in on this machine** (`-Unattended`): the policy **Allow log on through Remote Desktop
  Services** includes Remote Desktop Users (the default), and **Deny log on through Remote Desktop Services** does not
  name the user or its groups.
- **NTLM from the machine to itself** (`-Unattended`): the RPA Supervisor connects to `127.0.0.2` by Remote Desktop with
  Network Level Authentication, which uses NTLM for an address. Where your policy restricts NTLM, allow it for this
  machine.
- **The account itself**: enabled, allowed to sign in at this machine (no workstation list or logon hours that exclude
  it), and without "must change password at next logon".
- **A domain controller that answers** when the user is signed in and when you run `rpa set-password`.

## 4. A new password

When the password of the bot user changes (your directory's expiry, a rotation by your password vault, or an
administrator), store the new one where the install keeps it. In an administrator PowerShell on the machine:

```powershell
& "C:\Program Files\RPA Runner\rpa.cmd" set-password
```

It asks for the password without showing it. A job can give it on the input instead, as the first line (read as
UTF-8), never as an argument, through the pipe of `cmd /c`, where the command that prints it is a program:

```powershell
cmd /c '<the program of your vault that prints it> | "C:\Program Files\RPA Runner\rpa.cmd" set-password'
```

Not through PowerShell's own pipe (`... | & rpa.cmd`): with module logging on, PowerShell records what it pipes into a
program, while through `cmd /c` it sees only the command. The project's tests run this line with that logging on.

- **One check, then stop.** Windows checks the password once against the account. A password it does not accept is not
  stored, the one stored before stays, and the command says why and exits with 1; it does not try again, so it adds at
  most one failed sign-in to the account's lockout count.
- **What it stores.** With `-Unattended`, the RPA Supervisor's copy: the supervisor uses it from its next sign-in on,
  and a run in progress goes on. When the supervisor had stopped signing the user in after a wrong or expired password
  (`rpa status` says sign-ins are blocked), it restarts it. With `-AutoSignIn`, Windows' copy, used at the next start.
- **What it leaves alone.** `install.json`, the tokens, the Connection Lines and, on a machine enrolled with RPA
  Control, its machine key and enrollment. It writes one line to `install.log`, without the password.

**The runner's certificate.** The runner protects its certificate with the bot user's Windows profile. After an
administrator set a local user's password, the runner cannot read it any more: remove it, and on a direct install put
the new fingerprint into n8n ([section 10 of the Windows guide](windows.md#10-changing-the-tokens-and-the-certificates)).
Through RPA Control the RPA Supervisor reads the new certificate itself. What the bot
user's programs protected with the old password (an authenticator app's codes) is lost the same way. A password the
user changed itself, and for a domain user a password reset in the directory, keep that data readable.

## 5. The desktop size

With `-Unattended` the bot user's desktop is 1280 x 800 pixels. For another size, add both `"screenWidth"` and
`"screenHeight"` (whole numbers, 640 to 4096 wide and 480 to 4096 high) to `C:\Program Files\RPA Runner\install.json`
as an administrator, then `Restart-Service 'RPA Supervisor'`. An upgrade keeps them. With `-AutoSignIn` the size is
the console's.
