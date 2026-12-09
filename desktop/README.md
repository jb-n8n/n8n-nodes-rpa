# RPA desktop runner and ERP Demo

**For:** contributors who build the runner and the Windows package, and administrators who want to know how it listens. **What:** the runner's build, its listen addresses in each mode, its policy and how a release is made.

The runner speaks the desktop protocol and drives Windows apps through UI Automation; Run Steps sends it desktop
steps ([Steps: Desktop steps](../docs/reference/steps.md#desktop-steps)). To install the runner, the policy tool and,
with `-WithBrowser`, the RPA browser on a Windows machine, follow the [Windows install guide](../docs/install/windows.md),
which uses the packages this folder builds (`installer/`, released as `rpa-windows-x64.zip` and, for the browser,
`rpa-browser-windows-x64.zip`). The RPA browser serves one browser session at a time: a second browser run that starts while one is open waits for it up to **Wait for a Free Browser Session (Seconds)** (300 by default), then fails
`busy` with `No browser session of the browser service at wss://<host>:3000/ was free within the wait of 300 s (no_free_session).`.

| Path | What it is |
|---|---|
| `runner/src/Rpa.Runner.Core` | The platform-neutral part (net8.0): the WebSocket server (TLS, bearer token), JSON-RPC, the run lock and lease, the local policy floor, target resolution, snapshots and file retrieval. |
| `runner/src/Rpa.Runner.Windows` | The Windows driver (net8.0-windows): UI Automation through [FlaUI](https://github.com/FlaUI/FlaUI) (MIT), session health, the foreground check, window capture. |
| `runner/src/Rpa.Runner` | The executable, `RpaRunner.exe`. |
| `runner/src/Rpa.Runner.PolicyTool` | The policy tool, `RpaPolicy.exe`: shows a change to the policy file, asks, and applies it as an administrator. |
| `runner/src/Rpa.Supervisor.Core` | The platform-neutral part of the RPA Supervisor (net8.0): when to sign the bot user in and out, the connection to RPA Control and its runs, reading `install.json`, the supervisor's log. |
| `runner/src/Rpa.Supervisor` | The RPA Supervisor, `RpaSupervisor.exe`: the Windows service for unattended mode and its Remote Desktop host (see "Unattended mode"). |
| `runner/test/Rpa.Runner.Core.Tests` | Unit tests of the core with a fake desktop (run anywhere). |
| `runner/test/Rpa.Supervisor.Core.Tests` | Unit tests of the supervisor's core with fake sessions (run anywhere), and the `Windows` category: the machine key in the Windows key store (`Rpa.Supervisor/MachineKey.cs`, compiled in), skipped elsewhere; `--filter "Category!=Windows"` leaves it out. |
| `runner/test/Rpa.Runner.Scenario` | The protocol test client CI runs against the real runner and the ERP Demo on Windows. |
| `recorder/src/Rpa.Recorder.Core` | The platform-neutral part of the recorder (net8.0): the session that turns input into steps, the locator and secret rules, the recording file and the policy change file. |
| `recorder/src/Rpa.Recorder` | The recorder, `RpaRecorder.exe` (net8.0-windows): a bar that stays on top, and the hooks and UI Automation that watch the app. It saves a recording file for Import Steps; see [Record a bot](../docs/guides/record-a-bot.md). |
| `recorder/test/Rpa.Recorder.Core.Tests` | Unit tests of the recorder's core with fakes (run anywhere). |
| `recorder/test/Rpa.Recorder.Scenario` | The recorder scenario CI runs on Windows: a stand-in for a person drives the ERP Demo while `RpaRecorder.exe` records it, and the file is compared with a golden one. |
| `erp-demo` | ERP Demo: a small "legacy ERP" WinForms app with a v1 and a v2 UI. |
| `samples/wpf-demo`, `samples/webview2-demo` | A WPF app and a WebView2 app that CI drives through the runner ([Desktop support](../docs/reference/desktop-support.md)); not in the package. |
| `installer` | The Windows package: `Install-Rpa.ps1`, `Uninstall-Rpa.ps1` and their module (the package also holds the recorder, in `recorder\`), the start scripts and `Show-RpaConnection.ps1` (`scripts/`), the script that stages the two zips (`build/Stage.ps1`) and the Pester tests. |

## Running the runner

The runner is a user-mode program in the signed-in user's interactive session (it drives that user's desktop; a
Windows service cannot). Started by hand, as below, it listens on `wss://0.0.0.0:8765/rpa/v1` (`--bind` changes the
address) and refuses plain `ws://`. The installed package starts it by `mode` and `connection` in `install.json`:

- **Direct, signed in** (`-AutoSignIn`, or a person signs in): the runner listens on the runner's port, on every
  address, and checks its token inside TLS. The firewall rules (`-AllowFrom`) decide who may connect.
- **Dialing out to RPA Control** (`-ControlUrl`, unattended): the runner listens on `127.0.0.1` only, at its port
  (8765 by default), and nothing on the network reaches it. The machine opens no inbound port. RPA's own programs
  listen for nothing from the network, Windows' Remote Desktop service is on because the sign-in uses it from the
  machine to itself, and the machine's firewall decides whether port 3389 can be reached from the network: the
  installer opens no rule for it.

There is no direct unattended mode: running with nobody signed in needs RPA Control.

```powershell
$env:RPA_RUNNER_TOKEN_FILE = 'C:\ProgramData\RPA Runner\token'   # a file holding the token, 32 characters or more (or RPA_RUNNER_TOKEN)
$env:RPA_RUNNER_POLICY_FILE = 'C:\ProgramData\RPA Runner\policy.json'
.\RpaRunner.exe                       # also --port/RPA_RUNNER_PORT, --bind, --data-dir, --policy: see --help
# RPA runner listening on wss://0.0.0.0:8765/rpa/v1, fingerprint 3A:...:7F
```

The token is never accepted on the command line, and launched apps never inherit any `RPA_RUNNER_*` variable. The
start line also goes to `<data dir>\logs\runner.log`, which rotates at 50 MiB and keeps `runner.1.log` and
`runner.2.log` (`RotatingLogFile.cs`). The start scripts' output logs rotate at each start instead, with the same
`.1` and `.2` names; what goes to stdout stops at 50 MiB in one run.

On first start the runner generates a self-signed certificate in the data directory (default
`%ProgramData%\RPA Runner\`, private key protected with DPAPI for the runner's Windows user) and prints its SHA-256
fingerprint; the n8n credential pins it. Logs go to `<data dir>\logs`. They record methods, outcomes and error codes,
never tokens, typed values or file contents.

The runner refuses to start without a policy file (default `<data dir>\policy.json`), and refuses when anyone but
administrators could change or replace it (its owner, its access rules, or its folder's). Prepare the data directory
as an administrator: the runner leaves an existing directory's permissions alone and creates only new files and the
`logs\` and `exports\` folders in it (those get an ACL for the runner's user, SYSTEM and Administrators). See
[`runner/policy.example.json`](runner/policy.example.json), which the package also holds as
`runner\policy.example.json`. It is an example of a whole policy file, not a change file for `RpaPolicy.exe apply`
(a change may not hold `maxFileBytes`, so the tool refuses it), and its app path is not where the package installs
the ERP Demo. The keys:

- `allowedApps`: the only executables `app.launch` starts. `exe` is the file name a step set names; `path` (required)
  pins the absolute local path that runs (UNC and device paths are refused). Optional: `sha256` pins the file's hash,
  checked at every launch while the file is held open; `allowedArgs` lists the exact argument lists a launch may pass
  (without it, none). An app without `sha256` starts only where administrators alone can change it: its file, its
  folder and every folder above it, the check helper programs get. Otherwise `app.launch` is `policy_refused`:
  `application "<exe>" at "<path>" is refused because <account> can change or replace "<file or folder>"; install it
  where only administrators can change files, or pin its sha256 in the policy`. An app with `sha256` is refused at a
  path the runner's own user could modify or replace, unless `allowUserWritable: true`, which applies only to an app
  with a pin. The pin checks the app's exe file only, not the other files in its folder (the DLLs it loads), so an app
  should still be installed where only administrators can change its folder whenever that is possible:
  `allowUserWritable` is for an app that cannot be. Install apps in a protected folder (such as `C:\Program Files`)
  and run the runner as a normal, non-elevated user.
- `writeControls`: controls (by process and automation id) that act only with `write: true`, including through a child
  element, the mouse landing on them, or the keyboard focus being on them. While any window of the run holds a write
  control, every key without `write: true` must be plain navigation (Tab, Shift+Tab, arrows, Home, End, PageUp,
  PageDown, Escape), and only Tab and Escape while a menu is open: Enter, Space, Alt, F10, Shift+F10 or a mnemonic
  could reach the write control without targeting it. A write control inside a web view is listed under the app's exe
  (as **Allow this app…** proposes it): the runner treats the web view's helper process (`helperProcesses`) as the app
  it descends from, so an entry naming the app, or the helper's exe, holds there too. A page's content can change
  without the app changing, so probe mode clicks a command inside a web view only when the policy also lists a
  write control under the helper's exe (`msedgewebview2.exe`); that extra entry is a deliberate step.
- `gatedKeys`: key chords that need `write: true` (in any spelling: `ctrl+s` is `Ctrl+S`). List the app's save and
  post shortcuts here.
- `maxFileBytes`: the largest file `file.retrieve` returns (default 20 MiB, at most 36 MiB).
- `helperProcesses`: processes an allowed app starts to host its UI, such as the WebView2 runtime that draws a web view
  app's window content:
  `[{ "exe": "msedgewebview2.exe", "pathPattern": "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\*\\msedgewebview2.exe" }]`.
  `pathPattern` is an absolute local path ending in `exe` with exactly one folder written as `*`, which matches any one
  folder name (WebView2's version folder changes on every update); no other wildcards. A process on such a path counts
  as the run's only while it descends from a process the run launched (in its job object, or by parent links that
  started in order, the launched process's id counting only while it still belongs to that process); the same
  executable started by anything else is another application, and `app.launch` never starts a helper. Without this
  entry a web view app's elements never resolve and input that would land on them is refused. Point the pattern at an
  administrators-only folder: the runner does not start when anyone but administrators (and SYSTEM) owns the folder
  before the `*`, or may create, delete or re-permission files in it, or delete, rename or re-permission it or a folder
  above it (`<policy>: the helper process pattern "<pathPattern>" is refused because <who> can ...`); a folder that does
  not exist yet is judged by the nearest one above it. A helper program whose own folder or file anyone else can
  change does not count as the run's, and the runner's log says why. The runner does not check the helper's Authenticode
  signature: the path pattern and the descent from an allowed app are the
  control.
- `clipboardRead` (default `false`): lets `clipboard.read` return the clipboard's text, for apps whose value is only
  available through a Copy button (a desktop authenticator app). The runner returns only text the run's own app copied
  right after one of the run's acts (see `clipboard.read` below), never what another application or a person put
  there; still, turn it on only for runners whose step sets need it.

Each launched app runs in its own Windows job object: the run's windows are those of processes in it, and the run's end
(or its expired lease, or the runner exiting) ends the whole process tree. The log and export directories it creates get an
explicit ACL: the runner's user, SYSTEM and Administrators only.

A run acts only on windows of processes it launched whose executable is allowed. If another application's window holds
the foreground and the runner cannot bring the run's window back, the action is refused; OS surfaces (notifications, the
taskbar, the Start menu) are ignored. Two act modes serve AI repair (only the engine's desktop repair sends them, when Run Steps has
AI Repair on and a chat model connected):

- `mode: "repair"` explores. It allows only `expand`, `read`, `key` with the value `Escape` and no target, and
  `click` on tabs, list items and tree items. It never moves the focus (a focus change runs the app's leave and
  validation code, which some apps use to save). It never expands or clicks a control whose name or automation id has a
  write word (save, post, submit, confirm, ok and the like, in English, German, French, Spanish and Japanese: the engine's list) or that reads like it deletes, cancels,
  rejects or signs out (the deny list below), never chooses an item of a combo box (a form value), and never acts on a
  declared write control. Escape is allowed only while a popup menu of its window is
  open (a top-level menu window it owns; a menu bar does not count), so it only closes that menu: in a dialog it would
  press the cancel button, which may discard or cancel something. An `Escape` listed in `gatedKeys` stays refused.
- `mode: "probe"` clicks once on a control the repair added or retargeted, before anyone approved it. It allows only
  `click` and `doubleClick` (a step that types, selects or checks waits for approval), never with `write: true`, never
  on a declared write control, and never on a control whose name or automation id has a write word or reads like it
  deletes, cancels, rejects or signs out (the engine's denylist, plus discard, matched after the engine's normalization:
  invisible characters, accents and look-alike letters do not hide a word). The control must be
  a button, menu item, link, tab, list item or tree item (not a combo box item), in a window whose title and static
  text have no write word: a dialog's default button does whatever the dialog says. The words are those of five
  languages; for an app in another language list its write controls in the policy
  ([Security](../docs/reference/security.md#desktop-runs)). A command is a link, a split button, or a button or menu item
  unless it opens a submenu or a drop-down (UI Automation's ExpandCollapse pattern) or its label ends in an ellipsis
  (`...` or `…`, Windows' sign for "opens a dialog"). Probe mode clicks no command in a dialog: a `Window` with an owner window
  (WinForms `ShowDialog` and Win32 dialogs set one) or of class `#32770` (message boxes, file dialogs), the target's
  own window or one between it and the target. While the policy lists no write control of the app (by its exe name),
  it clicks no command at all, only tabs, list and tree items and what opens a menu or a dialog: list the app's write
  controls before you turn on AI repair. Nor does it click a command whose name has no letter (an icon-only button):
  there are no words to read, so list it under `writeControls` if it writes. A run makes at most 12 probe acts.
  Every check runs again on an element the runner finds anew after the first one went away.

Key chords that reach the Windows shell rather than the app (anything with Win, Ctrl+Esc, Ctrl+Shift+Esc,
Alt+Tab, Alt+Esc) are never sent. `type` goes only into editable text fields and the parts (spinners) of a date field,
as Unicode keystrokes (no shortcuts or mnemonics), and stops if the keyboard focus moves. `type`, `check` and `select`
then read the control back (a read is not input) and succeed only when it shows what was asked
([What a step checks](../docs/reference/desktop-support.md#what-a-step-checks)).

**This is weaker than the browser's network policy.** The browser policy is enforced on the network: every request
and redirect is checked against an allow-list. A desktop app talks to its own back end, which the runner cannot
filter. The runner limits which apps and windows a run touches, which controls and keys count as writes, and where
files come from; what an allowed app does with an allowed click is up to the app. On a person's own desktop the runner
acts with that person's access. Three limits to keep in mind:

- `write: true` and `mode: "repair"` or `"probe"` are chosen by the caller. They keep honest mistakes and AI repair away from
  writes. Against a caller that holds the runner token and nothing else (a compromised n8n without the browser
  token), the runner still applies the allowed apps and windows, the shell-chord block, export confinement and
  password redaction.
- An allowed app's own file dialogs carry shell powers: through them a caller can copy files the runner's user can
  read into the export directory, or start programs from a context menu (those programs are not the run's, so the
  runner will not act on them). `file.retrieve` itself reads only from the run's export directory. A dedicated
  Windows user with AppLocker narrows what that user can start.
- The RPA browser runs as the same Windows user as the runner when it is installed beside it, which the installer
  does only with `-WithBrowser`. With the browser installed, whoever holds the browser token and can reach the
  browser's port acts as the bot user through the browser: it can read the files the bot user can read (the runner's
  token among them), and it can create files with a name and content of its choice where the bot user can write,
  which is a way to run programs as the bot user. The runner's policy does not limit that, so the policy is a limit
  for the runner token only. On a machine where the policy must hold against n8n itself, install without the browser
  (the default) and run the browser on another machine. On Windows Server 2022 a plain Playwright client with the browser token
  read a file of the bot user through a `file://` page, and, after a CDP session set the download folder of its
  browser context (`Browser.setDownloadBehavior`), saved a download with the name and content it chose into a folder
  of the bot user's profile; the file belonged to the bot user. A file only administrators could read was refused.

## Unattended mode

The runner needs a signed-in, unlocked desktop. In unattended mode nobody has to be signed in. The RPA Supervisor, a
Windows service (`RPA Supervisor`, `RpaSupervisor.exe`, running as SYSTEM), holds the machine's connection to RPA
Control and listens on no address. When RPA Control opens a run on a data channel, the service signs the bot user in
over a Remote Desktop connection from the machine to itself (to `127.0.0.2`, through the RDP client control that ships
with Windows), waits until the session is Active and the runner listens inside it on `127.0.0.1`, and carries the run
to the runner, with the runner's token and its pinned certificate. When no run has held the session for
`idleSeconds`, it signs the bot user out again. One bot user, one session at a time. Unattended mode always dials out
to RPA Control, and an unattended machine has no browser: unattended browser work runs in the browser service.

`Install-Rpa.ps1 -Unattended -ControlUrl <address> [-IdleSeconds 15]` sets this up on Windows Server 2019 or later (it
refuses Windows 10 and 11, where it was not tested, `-AutoSignIn` with it, and `-Unattended` without `-ControlUrl`): it
puts the bot user into Remote Desktop Users, turns Remote Desktop on with the registry value alone when it is off (no
firewall rule for Remote Desktop), stores the bot user's password in the LSA secret, and registers the service
(LocalSystem, automatic start, started again a minute after a failure). No firewall rule points at the service. The
start scripts read `mode` from `install.json` and let the runner listen on `127.0.0.1` (`RPA_RUNNER_BIND`) at its one
port.

After the service starts, the installer runs `RpaSupervisor.exe sign-in` and waits up to 120 s. The service signs the
bot user in, then reaches the runner in that session as it does for a run: on `127.0.0.1`, with the runner's pinned
certificate and its token, within 90 s for both. It closes that connection at once and answers. So the bot user's
profile and the runner's certificate exist before the first run, and the idle time starts only after the answer. The
installer then says `<user> was signed in, and the runner answered after <n> s`. The command and the service talk through three named events,
`Global\RPA Supervisor sign in`, `Global\RPA Supervisor signed in` and `Global\RPA Supervisor sign-in failed`. The
service makes them with an access list of its own: SYSTEM owns them and has full control, Administrators may only wait
on them, set them and read their owner and access list, and nobody else, the bot user included, may open them. Both
sides use an event only when SYSTEM owns it and its access list is exactly that. An event of that name made by anyone
else is refused, and the first sign-in is then skipped with a warning. A first sign-in that fails or takes longer is a
warning too, not a failed install: the first run then takes longer. The service signs the bot user in for these two
reasons only, a run RPA Control opens and this first sign-in.

An upgrade keeps unattended mode and its idle time. `Uninstall-Rpa.ps1` puts back what it changed. The install guide,
[`docs/install/windows.md`](../docs/install/windows.md), section 4, "Running with nobody signed in", is the user's
side of this.

The service reads `install.json` in the install directory (`%ProgramFiles%\RPA Runner`), which the installer writes:

| Field | Meaning |
|---|---|
| `mode` | `"unattended"` makes the service sign the bot user in. With anything else it writes one line to its log and signs nobody in, and still dials out to RPA Control when `connection` is `"outbound"`. |
| `user` | The bot user: a local Windows user, as `name`, `.\name` or `<this machine>\name`, or a domain user, as `DOMAIN\name`. |
| `runnerPort` | The port the runner listens on, on `127.0.0.1`, in the bot user's session, where the service carries each run (8765 by default). |
| `idleSeconds` | How long the session stays signed in without a run (default 15, 0 to 86400). |

A field that is missing or wrong stops the service at start. The reason is in its log, in one line. The bot user's password is read from the local security authority (the LSA secret
`L$RpaRunnerBotPassword`, which standard users cannot read) for each sign-in. It reaches the Remote Desktop host process
on its standard input, never on a command line, and is not written to the log or any file. The Remote Desktop connection
does not check the server's identity: the server is the machine itself, over the loopback. Before each sign-in the
service checks that the machine's Remote Desktop service (TermService) is running and that every listener on port 3389
is that service: while the service is stopped any user may listen on the port, and such a listener stays after the
service starts again. Until both hold, no sign-in is tried and the run waits. It does not check who answers on
the port after that check.

The machine needs Remote Desktop turned on with Network Level Authentication, and the bot user in the Remote Desktop
Users group. The installer turns Remote Desktop on (the registry value only) and adds the bot user to that group. It
does not check Network Level Authentication: check that it is on. The service refuses a run rather than act on a session it did not create: when someone is signed in
as the bot user (at the console or over Remote Desktop), runs are refused until that session is signed out. When
Windows refuses the password, or the account (unknown, disabled, locked, restricted or expired), or the password has
expired or must change, the service tries no further sign-in until it is restarted, because retrying could lock the
account out. Another refusal by the Remote Desktop client fails that run only.

The service's log and state are in `%ProgramData%\RPA Runner\supervisor\`, a folder the installer creates for SYSTEM and
administrators only (the service does not create it); when it is missing, is a link, or is owned by anyone but SYSTEM or
Administrators, the service does not start, and says so in the Windows event log. The log is `supervisor.log` there
(rotated at 50 MiB into `supervisor.1.log` and `supervisor.2.log`). It records sign-ins, sign-outs and failures with their reasons, never a password, a
token or bytes of a run, and writes the same failure at most once in 30 s. `supervisor-state.json` names the
session the service created and its last failure, so that after a restart it signs its own stale session out and leaves
anyone else's alone. A run waits up to 90 s for the session and the runner together. The first sign-in after a
restart, or of a new user, can take most of that.

## Changing the policy

`RpaPolicy.exe` changes the policy file for you. It prints what a change does in plain lines, asks, and writes the
file. It needs administrator rights, because only administrators may change the policy. There are three ways to
start it, and they look different:

- **From an administrator console** (a Command Prompt or PowerShell window opened with "Run as administrator"). The
  tool prints into that window and returns to its prompt. Use this way for `--yes` and `--policy`.
- **As the SYSTEM account**, as a management tool (Intune, Configuration Manager) or a scheduled task runs a command.
  `--yes` and `--policy` are taken. Where nobody can type into the tool's console, a change without `--yes` is
  refused at once, with exit code 1:
  `As SYSTEM with nobody to answer, the tool does not ask: run the command again with --yes to apply the change. Nothing was changed.`
- **From anywhere else** (a normal console, a shortcut, another program). Windows shows its administrator prompt, and
  the tool then opens a console window of its own. In that window `--yes` is ignored (the tool prints
  `--yes is ignored: start RpaPolicy from an administrator console or as SYSTEM` and asks anyway) and `--policy` is
  refused (`--policy needs an administrator console or the SYSTEM account`), because whoever started the tool chose
  its arguments while the administrator prompt showed only the program's name. Before it asks, the tool also looks at the size of that
  window's buffer (see "What the tool prints"). Before the window closes the tool prints `Press Enter to close.` and
  waits, so its output can be read, except after a change applied without a problem when started with
  `--close-on-success`, as the recorder starts it.

The test behind this: the tool honours `--yes` and `--policy` when its own process runs as the SYSTEM account, which
the administrator prompt never gives, or when it shares its console with at least one other program and every
program attached to that console is elevated. It asks Windows about each one, and a program it cannot ask about
counts as not elevated. Otherwise, alone in its console, without a console, or beside a program that is not elevated
(in a console that an elevation helper shares with a normal shell, for example), it ignores `--yes` and refuses
`--policy`.

The wait for Enter has its own test: the tool waits when no other program is attached to its console, the console
has a window, the tool runs on the window station of a signed-in desktop, and its input is that console. The test
does not ask whether the window can be seen, so a tool alone in a console with a hidden window on a signed-in desktop
waits as well. Without a console, on a window station nobody is signed in to (a service, or a scheduled task set to
run whether a user is signed in or not), or with input that comes from a file or a pipe, it does not wait.

```powershell
.\RpaPolicy.exe show
.\RpaPolicy.exe allow-app "C:\Program Files\ERP Demo\ErpDemo.exe" --pin-hash
# Changing the policy at C:\ProgramData\RPA Runner\policy.json (0 app(s), 0 helper process pattern(s) today).
# Allow app "ErpDemo.exe" at "C:\\Program Files\\ERP Demo\\ErpDemo.exe"
#         (SHA-256 pinned
#         3A7F5C1E9B2D4F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8)
# This change: 1 app(s) allowed or updated, 0 helper process pattern(s), 0 write control(s), 0 gated key(s).
# Apply these changes? [y/N] y
# Policy updated. The runner restarts within 10 seconds and uses the new policy.
.\RpaPolicy.exe apply change.json
```

- `show` prints the policy file, and says why when the runner would refuse it.
- `check` runs the runner's start checks of the policy file (who can change it, its text, the folders of its helper
  process patterns) and prints the runner's refusal with exit code 1, or that the runner can start with it. Before an
  upgrade the installer runs the new package's `check` and, when the new runner would not start, refuses with that
  sentence and changes nothing. `apply` and `allow-app` refuse, before they write, a change that leaves a helper
  process pattern the runner would refuse.
- `allow-app <path-to-exe>` adds the application to `allowedApps` with its file name and full path. `--pin-hash` also
  pins the file's SHA-256, so the runner starts only a file with that hash (run the command again after the app is
  updated). An app the policy already has keeps its allowed argument lists, and its pin unless `--pin-hash` gives a
  new one. Give the application by its real location on a local drive (the tests are described below). A UNC or device
  path (`\\server\share\...`, `\\.\...`) and a short (8.3) name are refused before the tool opens anything, with
  the messages a change file gets for such a path. `--pin-hash` reads the file as a stream
  (`Application file not found: <path>` when there is none).
- `apply <change.json>` adds what a change file lists. A change file is a JSON object with any of `allowedApps`,
  `writeControls`, `gatedKeys`, `helperProcesses` and `clipboardRead`, written as in the policy file. It must be on a
  local drive (`the change file must be on a local drive` for a UNC or device path). Two things only a change file
  may have, both shown in the question and never written into the policy: a `name` in a `writeControls` entry (the
  control's name), and `leftOutControls`, entries of `exe`, `automationId` and `name` for controls that were not
  proposed because their ids are those of Windows' standard dialog buttons (OK, Cancel, Yes, No and the like), which
  every dialog of an app shares: 1 to 11 in a classic dialog, `CommandButton_1` to `CommandButton_11` in a task dialog
  (such as "Confirm Save As"). A `leftOutControls` entry with any other id is refused
  (`the change: leftOutControls lists only the ids of Windows' standard dialog buttons (1 to 11, CommandButton_1 to CommandButton_11), not "<id>"`). The
  recorder's change file has both: the buttons its recording clicked that the engine's review page ticks as writes
  (`recorder/src/Rpa.Recorder.Core/WriteRules.cs`), and the standard dialog buttons among them.
- The change file and the application are paths chosen by whoever started the tool, and the tool works with
  administrator rights. Before it opens such a path or writes it into the policy (`allow-app` with and without
  `--pin-hash`), it tests the path itself:
  - Its drive must be a letter that is a volume of its own with the drive type "fixed". A mapped network drive, a
    removable drive and a letter that `subst` made for a folder are refused.
  - No name in the path may be a link (a junction, a symbolic link, a mount point). The tool asks about each name
    from the drive downward without following it and stops at the first link, so it does not go where the link
    leads (a network share, for example).

  A path that fails either test is refused: `<path> is not a regular file on a local drive`. So give an application
  by its real location, not through a link or a substituted drive letter: a policy entry under such a path would
  name whatever the link points to later.

  Then the tool opens the file once (`apply` always, `allow-app` only for `--pin-hash`). It does not follow a link in
  the last name of the path, and it asks Windows to let a named pipe's server on this machine identify the tool's
  user without acting as that user. It reads the file only when what it opened is a regular file whose final path
  is on a local fixed drive; a folder, a link, a pipe or another device, and a file on a network share or a
  removable drive get the same refusal. This second test also covers a path that someone changed between the first
  test and the open; the open has then gone where the path led, and the tool reads nothing from it.
- Every command takes `--policy <path>` (default `%ProgramData%\RPA Runner\policy.json`). `apply` and `allow-app` take
  `--yes`, which writes without asking. Both options work only from an administrator console or as the SYSTEM
  account.

### What a change may do

A change only adds. Entries the policy already has are skipped, `clipboardRead` may only be `true`, and `maxFileBytes`
or an unknown key is refused: to remove an entry or change the file size limit, edit the policy file by hand. A change
whose result the runner would refuse is refused, and nothing is written.

An `allowedApps` entry with the same `exe` and `path` as an existing one (in any letter case) is merged into the
existing entry and does not take its place:

- `sha256` sets the pin or changes it. An entry without `sha256` keeps the existing pin; a change does not remove one.
- `allowedArgs` lists are added to the existing lists (a list is the same when its strings are equal, in order); a
  change does not remove one.
- `allowUserWritable: true` turns it on. Left out, it stays as it is. `false` for an entry where it is on is refused
  (`a policy change cannot turn allowUserWritable off for <path>`).

A change file may be written by a user who is not an administrator (a recorder, for example), and the lines the tool
prints are all the administrator sees before saying yes. So the tool limits a change and the length of what it prints
for it:

| Refused | Message |
|---|---|
| A change file larger than 256 KiB (checked before it is read) | `the change file is larger than 256 KiB` |
| More than 40 entries in `allowedApps`, `writeControls`, `gatedKeys`, `helperProcesses` and `leftOutControls` together, each allowed argument list counting as one | `a change may hold at most 40 entries; this one holds <n>` |
| An argument list with more than 20 arguments | `an allowed argument list may hold at most 20 arguments` |
| A name, path, id or argument longer than 260 characters | `a value in the change is longer than 260 characters` |
| A short (8.3) name such as `C:\PROGRA~1\...` in an app `path` or a helper `pathPattern` (any `~` followed by a digit): it would name an existing entry's file without being that entry | `write the full path, not a short (8.3) name: <the path>` |
| An entry that is not an object, or an argument that is not text | `an entry in <key> must be an object`, `an allowed argument must be text` |
| A summary longer than 8,000 characters: everything the tool prints for the change before it asks, from the first line to the count line, as printed (line breaks and the eight spaces of continued rows counted). A value shown as `\uXXXX` escapes is six times as long as it is in the file. | `the summary of this change would be longer than 8000 characters; split it into smaller changes` |
| A key the policy file does not have, at the top or inside an entry | `the change: unknown key "<key>"`, `the change: unknown key "<key>" in <list>` |

A refusal that repeats a name or a value from a file (a key, a path, a key chord, an exe name) prints it like a value
in the summary: in double quotes with `\uXXXX` escapes, and only its first 60 characters, followed by `...` when it
is longer. The same checks and the same form apply to the policy file itself (`show`, and the policy a change is merged
into), with the file's path or `the current policy` in place of `the change`.

### What the tool prints

The first line names the policy file: `Creating a new policy at <path>.` or
`Changing the policy at <path> (<n> app(s), <m> helper process pattern(s) today).` Then one line for each thing the
change does. Lines that only tighten the policy come first, lines that widen what may run come after them, then the
controls a change leaves out (they change nothing), and a count line is last, directly above the prompt:

| Line | Meaning |
|---|---|
| `Add write control "<exe>" / "<automationId>"` | A new `writeControls` entry. |
| `Protect "<name>" ("<automationId>") of "<exe>" as a write control` | A new `writeControls` entry with a `name`. Under the last of them: `A run must then mark a step as a write to press one of these, and to press any key but Tab, arrows, Home, End, PageUp, PageDown or Escape while a window that holds one is open.` |
| `Bots of "<exe>" approved earlier stop where they press one of these buttons, or a key other than Tab, arrows, Home, End, PageUp, PageDown or Escape while a window that holds one is open, unless that step was ticked as a write. Sign such a bot again on the import form with that step ticked.` | Under the write controls a change adds for an app the policy already allowed: bots of that app may exist, approved without such a step marked as a write. |
| `Add gated key "<chord>"` | A new `gatedKeys` entry. |
| `Allow app "<exe>" at "<path>"` | A new `allowedApps` entry. ` (SHA-256 pinned <64 hex digits>)` follows when it sets `sha256`. |
| `Update app "<exe>" at "<path>" (<what changes>)` | The existing entry for this exe and path changes. In the parentheses, joined by `; `: `SHA-256 pinned <hash>` (it had no pin), `SHA-256 pin changed from <hash> to <hash>`, `allowed arguments added`, `user-writable path allowed`. |
| `  with arguments: "<arg>" "<arg>" ...` | Under an `Allow app` or `Update app` line, one line for each `allowedArgs` list it adds; `  with arguments: (none)` for an empty list. |
| `Add helper process "<exe>" at "<pathPattern>"` | A new `helperProcesses` entry. |
| `Turn on clipboard read` | `clipboardRead` becomes `true`. |
| `Not protected: "<name>" ("<automationId>") of "<exe>": 1 to 11 are the ids of Windows' standard dialog buttons, which every dialog of the app shares` | A `leftOutControls` entry the policy does not protect. Nothing is written for it, and a change that has nothing else gets no question. For a task dialog's button the reason reads `: CommandButton_1 to CommandButton_11 are the ids of the standard buttons of Windows' task dialogs, which every task dialog of the app shares`. |
| `This change: <a> app(s) allowed or updated, <h> helper process pattern(s), <w> write control(s), <k> gated key(s).` | The count of the lines above (`, clipboard read turned on` before the full stop when it is). Compare it with what you read: if lines scrolled out of view, the counts still show them. |

The tool breaks a long line itself, into rows of at most 76 characters, and starts every row after the first with
eight spaces. Its own words are broken only after a space, so the words a line starts with (up to the opening quote
of its first value), every other word of the tool's and a 64-digit hash each stay on one row. Inside a value a break
falls between characters as printed, with a `\uXXXX`, `\"` or `\\` kept whole, and not next to one of the value's
spaces where that can be avoided inside the value: put the rows together without the eight spaces and you have the
line.

Where this holds: for the summary lines, and for every refusal and failure message. There, in a window at least 77
columns wide, every row after a line's first starts with eight spaces, and a row that starts at the left edge is the
start of one of the tool's lines (a `with arguments` line starts after two spaces). So text from a change file or
from the policy file is not at the start of a row: it follows the tool's own words, or it is on a row that starts
with eight spaces. Where it does not hold in that form:

- Some messages start with a path, not with the tool's words. `<path> is not a regular file on a local drive`
  starts with the path as it was given on the command line, which whoever started the tool chose; read such a line
  to its end. `<path> exists and is not a folder; ...`, `<path> is a folder, not a policy file; ...` and the line
  with which `show` says why the runner would refuse the file (`<path>: ...`) start with the backup folder's or the
  policy file's own path.
- `show` prints your policy file. Each line of the file starts a row with whatever the file holds, and only the rest
  of a long line is on rows that start with eight spaces (a line of the file that itself starts with eight spaces
  looks the same).
- The first line (`Creating a new policy ...`, `Changing the policy ...`, `Policy file: ...`), the count line and the
  tool's fixed messages (`Policy updated. ...`) are not broken by the tool. They hold the tool's own words, numbers
  and the policy file's path (the default, or the one you gave with `--policy`); in a window narrower than they are,
  the console breaks them.

Before it asks, the tool reads the size of its console's screen buffer: its width, and the rows it keeps and lets
you scroll back to. Whoever starts the tool through the administrator prompt may be able to choose that size. When
the buffer has fewer than 77 columns, or keeps fewer rows than the first line, the summary, the count line and the
prompt take in 77 columns, the tool does not ask and exits 1:
`This window cannot show the whole summary (it needs <rows> rows and 77 columns). Start RpaPolicy from an
administrator console and run the command again.` The test is made only when the tool is about to ask and its output
is a console. It looks at the buffer, not at how much of it the window shows at once. A terminal that keeps its
scrollback itself may report a buffer only as tall as its window; a long summary is then refused in it, also in an
administrator console (use a classic console window or a taller window, or split the change).

Warnings come directly under the line they belong to (under an app line, before its `with arguments` lines):

| Warning | When |
|---|---|
| `WARNING: this line holds characters outside plain ASCII, shown as \u escapes` | A value in the line has a character other than a printable ASCII one. |
| `WARNING: a value in this line has leading, trailing or repeated spaces` | A value in the line starts or ends with a space, or has two or more spaces in a row. Spaces are printed as they are, and a long run of them can push the rest of a value onto the next row of the window, where it can look like a line of its own. |
| `WARNING: "<path>" can be changed by the runner's own user` | The app is, or becomes, `allowUserWritable`. It is printed on every line for such an app. |
| `WARNING: any program at this path counts as part of the app that started it` | Under every `Add helper process` line. |

Every value from the change is printed as a JSON string literal: in double quotes, with `"` and `\` escaped (so a
Windows path shows doubled backslashes) and every character outside printable ASCII written as `\uXXXX`. A no-break
space in `C:\Program Files` is printed as `\u00A0`, an invisible character as its code, and a file named
`x.exe (SHA-256 pinned)` inside its quotes; the quotes show where each value starts and ends. Everything else the tool
prints (messages, the `show` output, paths) has control and format characters written as `\uXXXX` too.

These measures make a misleading change harder to write; they do not replace reading the lines. Read each of them and
the count line, and answer `n` when anything is unclear. Limits that remain: a summary may be up to 8,000 characters
long (more than 100 rows), which the buffer keeps but a window does not show at once, so scroll up to the first
line (`Creating a new policy ...` or `Changing the policy ...`) before you answer; and the tool cannot tell whether a
path that looks right is the program you mean.

### What the tool writes, and what it trusts

- **The existing policy file.** Before the tool reads an existing policy file (for `show`, `apply` and `allow-app`) it
  runs the runner's own start check on it. When someone other than an administrator owns the file or could change or
  replace it, the tool stops: `the existing policy file cannot be trusted: <problem>; an administrator must check and
  replace it`. Such a file may have been put there by a user who is not an administrator.
- **Writing.** The tool writes the new policy to a temporary file beside the policy
  (`policy.json.<32 hex digits>.tmp`, created for Administrators and SYSTEM only) and swaps it in in one step. It
  compares the policy file with what it read at its start before it creates anything, and again, with the backup
  copy, directly before the swap, and does not swap when the file differs; a change made between that last comparison
  and the swap is not seen. When the file changed in between
  (another administrator edited it while you read the summary), the tool prints
  `the policy file changed while this change was being applied; nothing was written` and exits 1. Run the command
  again to see the change against the policy as it is now. When there was no policy file at the start, the new one
  is moved into place only if nothing has its name by then; otherwise the tool prints
  `a policy file appeared while the change was being applied; nothing was written` and exits 1. Look at the file that
  appeared before you run the command again: the tool did not make it.
- **Backups.** Before the swap the tool writes the old policy (the bytes it read at its start) to `policy-backups\`
  beside the policy, as `policy.json.<yyyyMMdd-HHmmss>.bak`. When that name is taken (by a file or a folder), the
  tool takes `-2.bak`, then `-3.bak`, and so on. The tool creates the folder for Administrators and SYSTEM only. A
  backup is a new file in that folder: its owner is Administrators and its access rules are the ones it inherits
  from the folder, not the policy file's (which let the runner's user read the policy). The tool does not delete a
  backup it has made, so a change that failed or was stopped after this step leaves a backup of a policy that did
  not change.
- **Copies of change files.** `apply` reads the change file once and copies it as a new file into `policy-changes\`
  beside the policy, as `<change file's name>.<yyyyMMdd-HHmmss>.json` (`-2`, `-3` and so on when that name is
  taken), then shows and applies that copy, so a change file that changes after the copy changes nothing. The tool
  creates the folder for Administrators and SYSTEM only, and stops when it is a link or someone other than an
  administrator owns it, can change it or can create files or folders in it:
  `the change folder cannot be trusted: <problem>; an administrator must check and remove it`. Each copy stays, as a
  record of what the tool was given; the tool does not delete copies, so remove old ones by hand when you no longer
  need them.
- **When writing fails.** The tool exits 1 and does not restart the runner. A failure before the swap (the
  temporary file or the backup could not be written) leaves the policy file untouched:
  `Writing the policy failed: <reason>. The runner keeps running with the policy it has.` After a swap that failed,
  the tool looks at what is under the policy's name before it removes anything:
  - The policy file is there and holds the old policy: the tool removes the temporary file and prints the message
    above.
  - The policy file is there, but holds something else or cannot be read (a file that another program is deleting
    keeps its name for a while and cannot be opened): the tool removes nothing and prints
    `... The policy file at <path> is still there, but the tool could not confirm that it is unchanged; look at it.
    A copy of the old policy is at <backup>. The changed policy, which was not applied, is at <temporary file>.`
    Look at the policy file; when it is gone or wrong, copy the backup to its path as described below, and delete
    the temporary file.
  - There is no policy file (Windows documents a failed replace that leaves none): the tool moves the old policy
    back from its backup copy, which fails when something has the name by then, gives it the permissions its folder
    gives, runs the runner's start check on it, and only then removes the temporary file:
    `... After the failed swap there was no policy file at <path>; the tool put the old policy back there from its
    backup copy, with the permissions its folder gives.` Permissions someone had set on the old file by hand are not
    carried over; when the start check finds a problem, the message names it.
  - There is no policy file and the old policy could not be moved back: both files stay where they are, and the
    message names them: `... After the failed swap there is no policy file at <path>, and putting the old policy
    back failed: <reason>. The old policy is at <backup>. The changed policy, which was not applied, is at
    <temporary file>. An administrator must put the old policy back at <path>: the runner reads it when it starts.`
    Copy the backup to the policy's path, check that the runner's user can read it and that only administrators can
    change it, and delete the temporary file.

  For a new policy the messages are `Writing the policy failed: <reason>. No policy file was written.` and, when
  the file is in place but still has the temporary file's permissions,
  `The policy file was written at <path>, but it could not be given the permissions of its folder: <reason>. ...`
  When a temporary file could not be removed, the message ends with its path.
- **What can stop a change before it is shown.** The runner's user may be able to create files and folders beside the
  policy, so the tool looks at what it is about to use before it prints the summary, and stops with exit 1 when:
  - a `policy-backups` folder is already there and is a link, or someone other than an administrator owns it, can
    change it or can create files or folders in it:
    `the backup folder cannot be trusted: <problem>; an administrator must check and remove it`;
  - a file has the folder's name: `<path> exists and is not a folder; an administrator must check and remove it`;
  - a folder has the policy file's name:
    `<path> is a folder, not a policy file; an administrator must check and remove it`.

  When one of these is shown, look at the item and at who created it, move anything you want to keep, remove the
  item, and run the command again. The tool does not remove it for you.
- **After writing.** The tool runs the runner's start check on the new policy file. When it finds a problem the tool
  says so, exits 1 and leaves the runner running: fix the permissions before the runner's next start.
- **The runner.** The tool then ends the running `RpaRunner.exe`, which reads the policy only at start. The runner's
  start script starts it again within 10 seconds; start a runner you started by hand again yourself. When the runner
  cannot be ended the tool prints `Policy updated, but the runner could not be restarted: ... Restart it by hand.`
- **Layout.** The tool writes the whole file in one layout (two-space indent, the key order of the example), so
  comments in a hand-edited policy are not kept; the backup still has them.

`Nothing to change.` means the policy already has everything; the file is not written and the runner is not restarted.

For `apply`, when the change names an app the policy already had and no write control of that app is in the policy
(an app allowed by an earlier version, for example), the tool says so, under the first line or under
`Nothing to change.`: `No write control is listed for "<exe>", so the runner gates no write in it. To protect its save
or post buttons, record a run that clicks them and apply that recording's change file the same way.` Started by the
recorder, its window then waits for Enter after `Nothing to change.` too. `allow-app`, the way to allow an app
without its buttons, does not say it.

Exit codes: 0 applied or nothing to change, 1 refused or failed, 2 wrong arguments (the usage is printed), 3 declined
at the prompt.

## ERP Demo

Sign in as `clerk` / `demo1234`, pick a company code (1000, 2000, 3000), search, select a row, Post it, or export the
results as CSV (a Save dialog). **Copy** (automation id `btnCopyDetail`) puts the selected row's detail on the
clipboard. The data is fixed, so tests can assert exact rows. v2 is the same app after an
"upgrade": Search is now **Find** (automation id `btnFind`), Export moved from **File** to a new **Reports** menu
(**Export line items...**), and a confirmation dialog comes before the Save dialog. Choose the default at build time
(`-p:ErpDemoUi=v2`) or at run time (`ErpDemo.exe --ui v2`). `ErpDemo.exe --vendors` opens the vendor list instead,
without a sign-in: a Win32 list view in details view (automation id `lstVendors`) of 300 fixed vendors, for
`table.read`. `--pin-column` adds a PIN column of made-up values to the line items grid (with `--vendors`, to the
vendor list), a credential-like column for the row target tests; without it nothing changes. The WPF and WebView2
samples take the same flag.

## Building and testing

```sh
dotnet build desktop/Rpa.Desktop.sln              # the Windows projects compile on Linux and macOS too
dotnet test desktop/runner/test/Rpa.Runner.Core.Tests
dotnet test desktop/recorder/test/Rpa.Recorder.Core.Tests
```

No .NET SDK? Mount the repository root, not only `desktop/`: the runner and the recorder embed the engine's word file (`packages/engine/src/policy/language-words.json`), and the build stops without it.
`docker run --rm -v "$PWD:/src" -w /src/desktop mcr.microsoft.com/dotnet/sdk:8.0 dotnet test runner/test/Rpa.Runner.Core.Tests`.

Each project's `packages.lock.json` pins its NuGet packages, the ones they pull in included, with their content
hashes. In CI the restore runs in locked mode and fails when a project's packages differ from its lock file. After you
change a `PackageReference`, run `dotnet restore desktop/Rpa.Desktop.sln --force-evaluate` and commit the lock files
it changes with the project.
The UI parts run only on Windows: the `desktop` workflow builds and publishes everything on `windows-latest` (Windows
Server 2025 in November 2026), starts
the runner and drives the ERP Demo through it with the scenario client, records the same flow with `RpaRecorder.exe`, then builds the Windows package, installs it
without the browser and drives it, adds the browser with `-WithBrowser` and drives that, upgrades and uninstalls it, checks that `-Unattended` without RPA Control is refused, and installs it again through RPA Control (`-ControlUrl`, unattended) and drives it through RPA Control and the RPA Supervisor. Its artifact `rpa-windows-package` holds the two zips, `rpa-windows-x64.zip` and `rpa-browser-windows-x64.zip`, with their SHA-256 and `Get-Rpa.ps1` (see
"Releasing the Windows package"); the artifacts `rpa-desktop-runner` and `erp-demo` are the self-contained win-x64
builds of the runner and the demo app (no .NET install needed).

## Releasing the Windows package

The maintainers release the Windows package, `rpa-windows-x64.zip`, the browser package `rpa-browser-windows-x64.zip`
and the MSI `rpa-windows-x64.msi` from the `Desktop release` workflow
(`.github/workflows/desktop-release.yml`). Pushing a tag `desktop-v<version>`, where `<version>` is the `<Version>` in
`desktop/Directory.Build.props` (for example `desktop-v0.4.0`), starts it. For a pre-release the `<Version>` is
`<major>.<minor>.0-beta.<N>` (for example `0.3.0-beta.1`; `<N>` is a number from 1 to 999 without leading zeros) and
the tag is `desktop-v0.3.0-beta.1`: the tag is always `desktop-v` and the `<Version>`, nothing else. The GitHub Release
of a version with `-beta.<N>` is a prerelease. The version is one the MSI can carry: major and minor at most 255, a
release's patch below 9000, a beta's patch 0 (and not `0.0.0-beta.N`); no other suffix is accepted (not `-rc.1`,
`-beta`, `-beta.01`, `-beta.1.2` or `+build`), and a refused version is stopped in the first job, with the part that
is wrong. A pre-release carries its whole version everywhere: the `VERSION` files, `Get-Rpa.ps1` (which downloads
its own release), the SBOMs, the version the runner and the RPA Supervisor report, and the `CHANGELOG.md` section
`## 0.3.0-beta.1`, which becomes its notes. The environment's deployment tag rule `desktop-v*` (below) matches these
tags too.

1. It checks that the environment `desktop-release` exists and has required reviewers, that the tag names that
   version, that the tagged commit is on `main`, and that `CHANGELOG.md` has a section `## <version>`, which becomes
   the release notes. The node's release of the same version number uses the same section. If any check fails,
   nothing is built. The notes are uploaded as an artifact, and their SHA-256 and the artifact's id are kept for
   step 4.
2. It runs the `desktop` workflow, which builds the package and tests it, builds the MSI from that package and reads
   its tables (`desktop/installer/test/Test-CiMsi.ps1`), then installs the package on `windows-latest` and drives it. The MSI's version
   must be the package's version as an MSI version (section 1 of `docs/install/windows-fleet.md`), its name
   `RPA Runner <version>`, its upgrade code the one of every RPA MSI, and its files those of the package's zip, by path
   and size. A job of its own then installs, upgrades and removes the MSI. When any of its jobs fails, nothing is released.
3. It checks the package it built. It downloads the package by the artifact id the `desktop` workflow reports, not by
   the artifact's name, so an artifact of the same name uploaded by another job of the run is not taken; the download
   fails if the archive differs from the digest GitHub recorded for that artifact (when it recorded one). It compares
   each zip's SHA-256 with the hash the `desktop` workflow computed when it staged the zip (not with the `.sha256` file
   in the artifact), checks that each `.sha256` file holds that same hash, that the `VERSION` file in the package's zip
   and `browser/VERSION` in the browser's zip are the tag's version, and that `Get-Rpa.ps1` names the version and both
   hashes. It downloads the MSI the same way, by its artifact id, and compares its SHA-256 with the hash the `desktop`
   workflow computed when it built the MSI. It does not read the MSI again: that hash makes it the file step 2
   checked. The MSI is never built here.
4. It waits until a required reviewer of the `desktop-release` environment approves the release (see "Before the
   first release" for what that approval covers). Then it downloads and checks the package again in the same way,
   downloads the notes by the id from step 1 (not by name) and compares them with the SHA-256 from step 1, checks
   that the tag still names the commit it built, checks the MSI again in the same way, records a build attestation of
   both zips, the MSI, `Get-Rpa.ps1` and the SBOMs, and creates the GitHub Release `desktop-v<version>` with the two
   zips, the MSI, their `.sha256` files, their SBOMs (`.cdx.json`) and `Get-Rpa.ps1`. It stops if a release
   for that tag exists already, a draft included; it does not replace one. The release is not marked as the
   repository's latest release, which stays the node's (a beta tag's release is marked a prerelease). `gh release create` makes it a draft, uploads the files and
   only then publishes it, so it works with immutable releases (below).

A manual run (Actions, `Desktop release`, Run workflow, on `main`) is a dry run: it does steps 1 to 3 with the
version of `desktop/Directory.Build.props` in place of a tag, and never attests or publishes anything.

**Before the first release**, in the repository settings:

- Environments: create the environment `desktop-release`, add required reviewers (the people who approve each
  release), and add a deployment tag rule `desktop-v*`. GitHub creates an environment that does not exist when a job
  first names it, with no protection; step 1 stops the workflow while `desktop-release` has no required reviewers.
- Rules, Rulesets: add a tag ruleset for `desktop-v*` that restricts creating, updating (moving) and deleting such
  tags, with only the release maintainers allowed to bypass it. The approval of the environment applies to a run of a
  workflow file that names the environment, and whoever can push a tag also chooses the workflow file of the tagged
  commit: one that leaves the environment out, or these checks, runs without asking anyone. The ruleset limits who
  can push such a tag.
- General, Releases: turn on **Enable release immutability**. A release published after that keeps its files and its
  tag: nobody, a leaked token included, can replace `Get-Rpa.ps1` or a zip on it, or move its tag. It covers only
  releases published once it is on, so turn it on before the first tag is pushed.

Then run the dry run once on `main`.

The package is not code-signed: the zips have no signature, and neither have the runner, the policy tool, the ERP
Demo or the PowerShell scripts in them (the files the browser package ships from other projects, such as `node.exe`
and Chromium, are as those projects publish them). What a release has instead is each file's SHA-256 and a build
attestation. Check both before you unpack a download, with the release's version in place of `<version>` (and the
same commands for `rpa-browser-windows-x64.zip` and `rpa-windows-x64.msi`):

```sh
gh attestation verify rpa-windows-x64.zip --repo jb-n8n/n8n-nodes-rpa \
  --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml \
  --source-ref refs/tags/desktop-v<version>
sha256sum -c rpa-windows-x64.zip.sha256
```

In PowerShell, compare `(Get-FileHash rpa-windows-x64.zip -Algorithm SHA256).Hash` with the hash in
`rpa-windows-x64.zip.sha256` (the case differs). The hash shows only that the download matches the file next to it
on the release page. The attestation shows which workflow, ref and commit of this repository attested the zip; with
the two flags above, `gh` refuses an attestation made by another workflow or for another ref. It does not show that
the commit was reviewed, or that the zip is what the source code would build elsewhere.

## Protocol

JSON-RPC 2.0 over WebSocket, one request per message, `Authorization: Bearer <token>` on the upgrade (HTTP 401
otherwise). Methods: `hello`, `run.begin` (`{ runId, leaseMs }`, 5000 to 600000), `run.heartbeat`, `run.end` (`{ runId }`, or with
`reserveFor` and `reserveMs` up to 30000: until then `run.begin` is busy for every other run id, so a repair's proof
takes the runner next),
`app.launch`, `snapshot`, `isVisible`, `resolve`, `act`, `windows`, `file.retrieve`, `clipboard.read`, `look`, `table.read`. Any
other method is -32601 (method not found): the only picture of the app the runner sends is `look`'s, masked. One run at a time; a lease that
expires ends the run as `run.end` does (its apps closed, the clipboard emptied, its export directory deleted). `run.end` answers at once and
the runner closes the run's apps after it: it asks them to close and stops any still open after 3 seconds. A
`run.begin` that comes meanwhile waits for that, up to 8 seconds, and then begins. It is `runner_busy` only while
another run or a reservation holds the runner, or when the close-down takes longer. Requests on one connection
are handled concurrently, so a `run.heartbeat` is answered while an `act` or `file.retrieve` is still running. The lease is also renewed when
any request for the run finishes, and never expires while one is in progress.

Error codes: -32001 `runner_busy`, -32002 `desktop_unavailable`, -32003 `policy_refused`, -32004 `not_found`,
-32005 `not_unique`, -32006 `expected_file_missing`, -32007 `timeout`, -32008 `no_run`, -32009 `limit` (`table.read`
and a row target's lookup), -32010 `row` (a row target found no row, or several); `error.data.name` carries the name.
Messages never contain typed values.

A target's condition with a key the runner does not know is `invalid params` (`target.path[i] has the unknown key
"…"`).

`resolve` and `act` look for their target every 200 ms until one candidate matches exactly one visible element or
`timeoutMs` runs out. A primary target that matched more than one element on every look for 3 seconds is answered
`not_unique` then (with the count and what to add to the locator), without waiting out a longer `timeoutMs`; a window
that is still drawing can show two matches for a moment and then one, which resolves. A target that matches nothing
waits the whole `timeoutMs` (`not_found`), and so does an `act` on a disabled element (`timeout`, with what to do
instead). A window selector that matches only a window of a copy of an allowed app that the run did not start (one a
person left open, or one an app that keeps one window handed the launch to) is `policy_refused` with a message that
says to close that copy.

Beyond the minimum: `act` with `action: "key"` may omit `target` (the key goes to the run's focused element, under the
same write checks); `snapshot` adds `truncated: true` when it stopped at `maxNodes` or `maxDepth`; `windows { runId }`
returns `{ windows: [{ title, exe, automationId, className, foreground }] }`, the run's top-level windows (its own and
owned windows, such as dialogs and open menu drop-downs, never another application's), the foreground window first
(`foreground: true`, only when it is the run's), then front to back, at most 20.

`look { runId, window?, maxNodes?, maxDepth?, labelStart, mask, maxEdge? }` is AI repair's view: the snapshot (as
`snapshot`) plus `picture { mime: "image/png", base64, width, height, masked, labels }`, a PNG of the run's own
top-level windows (each drawn from its own content with PrintWindow, on black; never the desktop or another
application's window), at most `maxEdge` (default and most 1280) pixels on its longer side, with snapshot node `i`
labelled `labelStart + i` on its bounding box when it is a control a repair acts on (button, menu item, tab, list or
tree item, edit, combo box, check box, radio button, link, split button, document; not grid cells or text). Before it is encoded, opaque black boxes cover every password or
credential-like field, every control the run typed into (by runtime id, or by process, control type and automation
id), and every control whose name, value, TextPattern text or LegacyIAccessible name or value contains a `mask` text
(at most 64, each at most 4096 characters; the engine sends the values it masks, except the step-signing key) or a
text the run typed, compared without case, ignoring texts under 4 characters. Elements are found in UI Automation's
raw view before and after the capture, and both sets are covered; an element whose text cannot be read is covered
whole. When a covered control's rectangle cannot be read, a window cannot be read through UI Automation, holds a child
window of another process, moved or changed size during the capture, or is drawn scaled for its display's DPI, a
window title holds a masked text, or there are more than 5000 elements to check, the answer carries `noPicture` (the
reason, which holds no value) and no picture. The log records the picture's size only. A runner older than the method
answers -32601.

`clipboard.read { runId }` returns `{ text }`, the clipboard's Unicode text (`""` when it holds none). It returns only
the run's own copy: it does not return text another application or a person copied (a password). A paste key
(`Ctrl+V`, `Shift+Insert`) is a key like any other, though: `act` sends it, the app pastes whatever the clipboard
holds, and an `act` with `action: "read"` or a `snapshot` returns the field's text (a password field, or one named
like a credential, comes back redacted). The runner empties the clipboard of its session (every format) before each
`run.begin` takes the runner and when each run ends, by `run.end`, its lease running out or the runner stopping, after
the run's apps are stopped: a run starts with nothing an earlier run copied. Emptying it is tried for about a second
while another application holds it open; a failure is a line in the log and does not stop the run. On a machine where the clipboard matters, such as a person's own desktop,
list both chords in `gatedKeys`, so that an `act` needs `write: true` to send them (an app's own Paste menu item is a
click, which the two chords do not cover). `clipboard.read` is `policy_refused`:

- unless the policy sets `clipboardRead`;
- while the foreground window is not one of the run's (the runner never brings its window back for a read: the text
  could then be another application's);
- before the run's first `act`, and more than 10 seconds after the run's most recent `act` finished;
- unless a process of the run owns the clipboard: the process of the clipboard's owner window (`GetClipboardOwner`,
  read while the runner holds the clipboard open) is a process the run launched (or a descendant of one) running one
  of the policy's pinned apps, or a helper process of the policy that descends from one (a WebView2 app copies from
  its `msedgewebview2.exe`). No owner window (text put there without one, or by an application that has exited) is
  refused too;
- unless the clipboard changed since the run's most recent `act`: the runner records the clipboard's sequence number
  (`GetClipboardSequenceNumber`) before every `act`, refused ones included, and the number read with the text must
  differ. So the read must follow the act that copied (a click on the app's Copy button) with no other act in
  between.

The owner and the sequence number are checked while the clipboard is open, before any text is copied out of it. Text
longer than 1000 characters is refused, not cut. A clipboard another application holds open is retried for 2
seconds, then `timeout`. A read that takes longer than 5 seconds (an owner that renders its text on demand and does
not answer) is a `timeout` that is not retried, and while that read still waits, the next `clipboard.read` is a
`timeout` at once rather than another waiting thread. The runner reads it on a short-lived STA thread in its own session and never logs the text or puts it in an error (the
log records `clipboard.read chars=<n>`). A runner older than the method answers -32601. The protocol stays version 1:
the method and the policy fields are additions.

`table.read { runId, target, maxRows, timeoutMs? }` returns `{ columns, rows }`: the column headers (`""` for one without
text; none when the control shows none) and every row of the grid, table or list in details view that `target`
resolves to, each row one text per cell (its Value, else its Name). It reads through UI Automation patterns only (Grid,
Table, GridItem, Scroll): no input, no selection, no focus. A row is known by its GridItem row, never by its text:
reading starts at the first row, and a control that virtualizes its rows is scrolled one view at a time (through the
Scroll pattern of the element or of the nearest ancestor that scrolls it) until every row was read; the scroll position
is put back however the read ends. A row seen on two pages must show the same text; another text, a gap, a first row
that is not row 0 or a row count that changed means the list changed while it was read, and the read starts again from
the top until `timeoutMs` (default 10000), then `timeout`. `maxRows` is 1 to 10000. More rows than `maxRows` (at once
when the control states more), more than 200 columns or more than 8 MiB of cell text (UTF-8) end the read with -32009
`limit` and a `limit: …` sentence that says what was reached, the row count the control states when it states one,
and what to do (raise `maxRows`, or narrow the list with the app's own search or filter first). An element without the
Grid pattern, or a control that does not number its rows, is `invalid params` (`the element does not …`); a password
or credential-like element is `policy_refused`. The rule a `read` keeps holds for every cell too: a cell whose element
is a password field or has a credential-like name or automation id, and every cell of a column whose header text or
header element is credential-like, comes back as an empty text (never its length), and the answer adds
`hiddenColumns`, the columns (from 0) in which that happened; the header text itself is returned. The log records
`table.read candidate=<n> rows=<n> columns=<n> hiddenColumns=<n>`, never a cell. A runner older than the method answers -32601. The protocol stays version 1.

A row target is an `act` target whose path holds one condition `{ "row": { "column", "equals", "cell"? } }`, alone in
its path element and after at least one condition: `column` and `cell` are a header text (the one header with exactly
that text) or a column index from 0 to 199, and `equals` is a non-empty text. Only `click`, `doubleClick`, `type`,
`check`, `uncheck` and `read` (with `cell`, the row condition last) take one, in step mode only; anywhere else (in
`resolve`, `isVisible`, `table.read`, a fallback, or a target with fallbacks) it is `invalid params`. The conditions
before it resolve the grid as `table.read` does; the runner then reads every row as `table.read` reads them (the same
limits, at most 5000 rows, and the same retry when the list changes) and compares the cell in `column` with `equals`,
exactly and ordinally. A column whose header is credential-like is `policy_refused` before any row is read, and so is a
hidden cell anywhere in that column, matched or not; a hidden cell is never compared. No row is -32010 `row: no row of
the list holds the value given in column "…"`; several are -32010 with their count, and no act. The one row is brought
on screen (its ScrollItem pattern, else a scroll from the top), read again, and must show the text it was found with,
else the list changed. The act then goes to the row's element, to its cell in `cell`, or to the one element the
conditions after the row match inside it; a `read` of a hidden cell is `policy_refused`. The scroll position is put
back after a failure; a row acted on stays on screen. The log records `row.find candidate=<n> rows=<n>`, never the
value.
