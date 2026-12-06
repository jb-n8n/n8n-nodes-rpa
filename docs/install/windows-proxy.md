# Windows machines behind a proxy, and RPA Control's pinned CA

**For:** the Windows administrator whose machines reach RPA Control through a proxy or with a pinned CA. **What:** the `-Proxy` and `-ControlCa` options and how to change them after the install.

A Windows machine that dials out to RPA Control ([Windows guide](windows.md#through-rpa-control)) opens three kinds of
connection to RPA Control's `https://` address: the enrollment, the machine's own connection (it waits there for
runs), and one data channel for each run. All three take the same route and check RPA Control's certificate the same
way. This page is about that route and that check: a proxy between the machine and RPA Control, the proxy's sign-in,
and a pinned certificate authority (CA).

The settings are given when the machine is enrolled: to `Get-Rpa.ps1` or `Install-Rpa.ps1` with `-ControlUrl`, or
to `rpa enroll`. To change them on an enrolled machine, run `rpa set-route` with the new ones
([section 6](#6-changing-the-route)): no token, and the machine stays the same machine.

## 1. Which way the machine goes

The first of these that applies:

1. **The proxy set for this machine** with `-Proxy`, at enrollment or with `rpa set-route`: its address, or the URL
   of its PAC file.
2. **The machine's WinHTTP proxy**, as `netsh winhttp show proxy` prints it (not a user's Internet Options), with its
   bypass list. It is read again for each connection, so a change applies to the next one.
3. **Directly.**

`-Proxy http://proxy.example.com:3128` gives the proxy's address. It starts with `http://`, or nothing: the connection
to RPA Control inside the proxy's tunnel is TLS all the same. An `https://` or SOCKS proxy is refused.

`-Proxy https://wpad.example.com/proxy.pac` (a URL with a path) gives a PAC file. For each connection, Windows (WinHTTP)
fetches it and runs it for RPA Control's address, and the machine takes the first proxy of its answer, or goes
directly when it says `DIRECT`. A PAC file that cannot be fetched or run, or that names no proxy the machine can use,
stops the connection with the reason: the machine never goes another way than the file says. Only the scheme, host,
port and path of the PAC file's URL are ever shown or logged, never its query.

Where the PAC file's URL holds a key in its query, keep it off command lines, which process auditing records:

- `Get-Rpa.ps1` and `Install-Rpa.ps1`, typed in PowerShell, hand `-Proxy` on in that PowerShell, without a new
  process. Give the URL from a variable or a file (`-Proxy (Get-Content .\pac-url.txt)`) rather than typing it where
  the shell's history keeps it. `powershell -File Get-Rpa.ps1 -Proxy ...` puts the URL on that command line, and so
  does the MSI's `PROXY` property on `msiexec`'s ([fleet guide, section 4](windows-fleet.md#4-enrollment-tokens)).
- `rpa enroll` and `rpa set-route` are started through `rpa.cmd`, so what follows `-Proxy` is on the command lines of
  `cmd.exe` and `powershell.exe`. Put the URL in a file, on one line, and give it with `-ProxyFile <file>`. `-Proxy`
  refuses a URL with a query. The file must be in a folder only administrators can change, as for `-ControlCa`.

From there, each of them hands the proxy to the service's program (`RpaSupervisor.exe`) on its input, never on a
command line.

## 2. The proxy's user name and password

Put them in a file, the user name (`DOMAIN\name`, `name@domain` or `name`) on the first line and the password on the
second, give the file with `-ProxyCredentialFile`, and remove it after the install:

```powershell
notepad proxy.txt
.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt `
  -Proxy http://proxy.example.com:3128 -ProxyCredentialFile .\proxy.txt -ControlCa .\rpa-ca.cer
Remove-Item .\token.txt, .\proxy.txt
```

Or let it ask: `-ProxyCredential (Get-Credential)` for `Get-Rpa.ps1` and `Install-Rpa.ps1`, `-ProxyCredential` for
`rpa enroll` and `rpa set-route`. A user name or password in `-Proxy` (`http://name:password@...`) is refused: a command line is not a place
for a password.

The machine keeps them in `connection.json`, which only SYSTEM and Administrators can read, encrypted for this machine
(Windows DPAPI, machine scope): a copy of the file on another machine gives nothing away. They are handed to
`RpaSupervisor.exe` on its input, never as an argument, and appear in no message and no log.

Who gets them when it asks to sign in (HTTP 407):

| The proxy | gets |
|---|---|
| given by its address (`-Proxy http://host:port`) | the user name and password, in Basic, Digest, NTLM or Negotiate |
| named by a PAC file fetched over `https://` | the user name and password in Digest, NTLM or Negotiate, never in Basic |
| named by a PAC file fetched over `http://` | nothing: no user name and password (giving them is refused), and not the machine's account |
| the machine's WinHTTP proxy | the machine's account, in NTLM or Negotiate |
| any of the first two, without a user name and password | the machine's account, in NTLM or Negotiate |

Basic sends the password in clear on the network between the machine and the proxy, so it goes only to a proxy an
administrator gave by its address. A PAC file fetched over `http://` could be changed on the way to name another
proxy, so a proxy it names gets nothing. The machine's account is the computer's account in its domain (the RPA
Supervisor runs as SYSTEM); it never goes in Basic. WinHTTP fetches a PAC file with the machine's account only over
`https://`.

## 3. Pinning RPA Control's CA

Without `-ControlCa`, RPA Control's certificate must chain to a CA in the machine's trusted roots, as for any program.
With `-ControlCa <file>`, it must chain to that CA, and the trusted roots are not used for RPA Control: a certificate
from any other CA is refused, also one a proxy makes when it inspects TLS.

The file holds the root CA at the top of RPA Control's chain, as PEM or DER (`.cer`, `.crt`, `.pem`): a CA that issued
itself, valid now. An intermediate CA, a server certificate or a private key is refused. The machine keeps it in
`connection.json`, which only SYSTEM and Administrators can change. When RPA Control's certificate comes from another
CA, pin that CA with `rpa set-route -ControlCa` ([section 6](#6-changing-the-route)). There is no setting that accepts
a certificate without these checks.

A proxy that inspects TLS shows the machine a certificate of its own, so a pinned machine refuses it and says so. Put
RPA Control's host on that proxy's bypass (no inspection) list. Without a pin, the machine accepts such a proxy when its
CA is in the trusted roots: pin RPA Control's CA where that must not happen.

## 4. See the route

`rpa status` ([Windows guide](windows.md#5-the-rpa-command), in an administrator PowerShell) says which way the
machine goes now, and the rule for RPA Control's certificate, for example:

```text
The connection to RPA Control goes through the proxy proxy.example.com:3128 set for this machine, with the user name and password set with it.
RPA Control's certificate must chain to the CA pinned for this machine (SHA-256 <fingerprint>); the Windows trust store is not used.
```

`supervisor.log` says the same when the RPA Supervisor connects, and again when the route changes (a PAC file's answer
or the WinHTTP settings). Before its first step, the installer asks RPA Control's `/healthz` by the same route and rule
(`RpaSupervisor.exe check`), so a proxy or a pin that would fail the enrollment stops it before anything changes. It
sends no credential, and RPA Control refuses the call (401 `unauthorized`): that refusal is the answer it waits for.
Any other answer, a 200 too, comes from something else at that address.

`Get-Rpa.ps1` downloads the package through `-Proxy` too, by the same rules for the user name and password. The
attestation check runs `gh`, which takes its proxy from `HTTPS_PROXY`.

## 5. When it is refused

"Give" below means: on an enrolled machine, with `rpa set-route` ([section 6](#6-changing-the-route)); during an
install or `rpa enroll`, which changed nothing, by running it again with the setting.

| What you see | What to do |
|---|---|
| `... asks for a user name and password (HTTP 407), and did not take this machine's account.` | Give the proxy's user name and password (`-ProxyCredentialFile` or `-ProxyCredential`) with `-Proxy`. |
| `... did not take the user name and password set for this machine (HTTP 407).` | Give the right ones. |
| `... asks for sign-in (HTTP 407), and no credential was sent to it: credentials are sent only to a proxy given by its address ...` | The proxy is named by a PAC file fetched over `http://`. Give `-Proxy` the proxy's address, or the PAC file's `https://` URL. |
| `... asks for sign-in (HTTP 407), and did not take ... A user name and password go in Basic, in clear, only to a proxy given by its address ...` | The proxy asks for Basic, and comes from the WinHTTP settings or a PAC file. Give `-Proxy http://host:port` and its user name and password. |
| `-ProxyCredential and -ProxyCredentialFile do not go with a PAC file fetched over http ...` | As above: the proxy's address, or the PAC file's `https://` URL. |
| `A PAC URL with a query can hold a key ...` | `rpa enroll` or `rpa set-route` refused a `-Proxy` with a query ([section 1](#1-which-way-the-machine-goes)): put the URL in a file, on one line, and give it with `-ProxyFile <file>`. |
| `RPA Control's certificate was refused (...): it is not for <host>.` | RPA Control's certificate is for another name than the one in its address. Use a name the certificate is for in the address, or give RPA Control a certificate for that name. No proxy is in the way. |
| `RPA Control's certificate was refused (...): only a certificate that chains to the CA pinned for this machine ...` | A proxy inspects TLS: put RPA Control's host on its bypass list. Or RPA Control's certificate comes from another CA: give `-ControlCa` and that CA. When the message also says `it is not for <host>`, both apply. |
| `RPA Control's certificate was refused (...): the Windows trust store does not accept its chain.` | No CA is pinned, and Windows does not trust the CA of the certificate it got. A proxy inspects TLS: put RPA Control's host on its bypass list. Or RPA Control's certificate comes from your own CA: give `-ControlCa` and that CA. |
| `RPA Control could not be reached at <url> (...). This machine's DNS does not know <host>: ...` | The name in `-ControlUrl` is wrong, or not in this machine's DNS. Check it, or add it to DNS or to the machine's hosts file. |
| `RPA Control could not be reached at <url> (...). Nothing took the connection at <host> port <port>: ...` or `Check that RPA Control runs at <host> port <port> and that no firewall drops that port.` | RPA Control does not run at that address and port, or a firewall blocks it. When the connection went directly because the WinHTTP settings or a PAC file say so, the message says that too. |
| `RPA Control could not be reached at <url> (RPA Control did not answer at this address: something else answered /healthz ...` | Another server answers at that host and port, such as a web server or a load balancer's own page. Check the host and port in `-ControlUrl`, and that RPA Control has started. |
| `RPA Control could not be reached at <url> (...). The connection went through the proxy ...: check that this proxy lets this machine reach <host> port <port>.` | The connection went through the proxy it names, set for this machine or the machine's WinHTTP proxy: check that it lets this machine reach RPA Control. |
| `The PAC file ... set for this machine could not be used for ...` or `... names no proxy this machine can use for ...` | Check that this machine can fetch the file (the WinHTTP error is named), or give `-Proxy` the proxy's address. |
| `... could not be reached (...). Check its address and that this machine can reach it.` | The proxy's address or port is wrong, or the network does not let the machine reach it. |
| `... refused to open a connection to RPA Control (HTTP <status>).` | The proxy does not let the machine reach RPA Control's host and port: ask its administrator to allow them. |
| `-Proxy, its credentials or -ControlCa cannot be used: ...` | The installer's check refused a setting (a CA file that is not a root CA, for example): the reason follows. |
| `<file> cannot be used: <account> can change or replace <file or folder>. ...` or `... it is not on a local drive. ...` | A non-administrator could put another file there (for `-ControlCa`, another CA to trust). Move the file to a folder on a local drive that only administrators can change, and run the command again. |

Each row's text is in [Errors](../reference/errors.md#the-machines-route-to-rpa-control) too.

## 6. Changing the route

On an enrolled machine, `rpa set-route` changes the proxy, its user name and password, and the pinned CA, in an
administrator PowerShell or from a deployment tool. It takes `-Proxy` or `-ProxyFile`, `-ProxyCredentialFile` or
`-ProxyCredential`, and `-ControlCa` as `rpa enroll` does, with the same refusals, and no token: these settings are the
machine's own, and RPA Control knows nothing of them. Its files follow the same rule as those of `rpa enroll`: the CA,
the proxy's file and the credential file must be on a local drive, in a folder only administrators can change, and one
another user could change or replace is refused before it is read, with nothing changed. The proxy is what you give
now: without `-Proxy` or `-ProxyFile` the machine goes by its WinHTTP settings or directly. A pinned CA must be given again or replaced, never left out: on a machine that pins
one, give `-ControlCa` with the CA to pin (the same file keeps the pin, another file replaces it); without it,
`rpa set-route` refuses before it reads anything, and nothing changes. It never stops pinning: for that, release the
name (`control release <name>`) and enroll the machine again without `-ControlCa`. The command says each change. It
first asks RPA Control's `/healthz` by the new route, without a credential, as the installer does. When that fails,
nothing is written, and the machine keeps its route and its connection. Otherwise it writes `connection.json` and restarts the RPA Supervisor, which connects by the
new route. The machine keeps its key, its name and its machine id.

```powershell
& "C:\Program Files\RPA Runner\rpa.cmd" set-route -Proxy http://proxy.example.com:3128 -ProxyCredentialFile .\proxy.txt -ControlCa .\rpa-ca.cer
Remove-Item .\proxy.txt
```

`rpa enroll` on an enrolled machine is a new enrollment with a new key, not a change of route: RPA Control refuses the
name the machine is enrolled under (`name_taken`), uses none of the token, and nothing changes on the machine (the key
that enrollment made is removed again). To enroll the machine anew, release its name first (`control release <name>`,
[RPA Control](rpa-control.md#11-afterwards)) and enroll it with a token of the same pool: it gets a new machine id,
and waits for an admin again when RPA Control approves new machines. An upgrade, by the MSI or the installer, keeps the
route; the MSI does not use `PROXY`, `PROXYUSER`, `PROXYPASSWORD` or `CONTROL_CA` on an enrolled machine.
