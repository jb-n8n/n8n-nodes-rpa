# Your first Windows desktop bot

**For:** someone building a bot. **What:** a first bot in a Windows app, from the install to a run with nobody signed in.

n8n reaches the Windows machines in one of two ways:

- **Through RPA Control**, the way this guide walks and the way for anything past a trial. The machines dial out to
  RPA Control, n8n asks it for a free machine of a pool, and no port is opened on any machine.
- **The direct connection**, for one machine on n8n's network: n8n connects to the machine on TCP port 8765. A first
  look takes about a third of the commands. From the second machine on, RPA Control takes less work: a new machine
  needs one token and no change in n8n. See
  [One machine on n8n's network: the direct connection](#one-machine-on-n8ns-network-the-direct-connection).

The guide records a bot in **ERP Demo**, a small sample app that comes with the package, approves it on n8n's import
form, and runs it from n8n with nobody signed in to Windows.

## In short

The numbered sections below give every command; through RPA Control, the path is:

1. Start RPA Control, and make an enrollment token (it lets one machine join a pool) and a client key for n8n
   ([the commands](../install/rpa-control.md#5-make-an-enrollment-token)).
2. On Windows Server, run `.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt` as
   administrator. The machine enrolls in the pool and dials out.
3. Set up n8n with one command: the import form, and the RPA Control credential (`setup --control`).
4. Record the work with the **RPA Recorder**, allow the app with one button, and choose **Show the file**.
5. Upload the recording on the form, read the steps and approve them.
6. Import the workflow the form gives you. Its Run Steps node comes with **Desktop Connection** set to
   **Through RPA Control**, **Machine or Pool** to **A Pool** and your pool in **Pool Name** (`setup --control-pool`).
   Put the app's password in an **RPA Secret Variables** credential, as the form's last page says, and run it.

## 1. Before you start

- **RPA Control and n8n**, in the compose stack of this repository: steps 1 to 5 of
  [Desktop bots through RPA Control](../install/rpa-control.md) start them, turn the admin key on and make an
  enrollment token for the pool `erp`. Keep the token for step 3. That page also says what RPA Control needs: a DNS
  name, a certificate the machines and n8n trust, and TCP port 443 open to the machines. The stack's n8n has the RPA
  node installed. It needs its owner account: `./quickstart.sh` creates it, with a random password of its own in
  `n8n-owner-login.txt` ([Quick start](../../README.md#quick-start)). Or open http://localhost:5678 and create it
  there. When n8n offers its own Assistant, choose **Set up later in Settings**.
- **A Windows Server 2019 or later machine** (a virtual machine is fine) with an administrator account. It must reach
  RPA Control's address; nothing has to reach it. Windows 10 and 11 have no unattended mode, so no RPA Control: use the
  direct connection there.
- The app your bot drives, installed for all users under `C:\Program Files`. ERP Demo already is.

Two words first. The **bot user** is the Windows account the bots work as (`rpa-runner`). A **pool** is a named group
of machines in RPA Control, here `erp`: a run takes any free machine of its pool.

## 2. Set up n8n with one command

One command makes the **import form**, where you upload a bot, read its steps and approve them, and the **RPA Control**
credential, with which the RPA node reaches the machines. It reads RPA Control's client key from a file, so the key is
never shown. In the repository folder, the first line makes a client key for the pool `erp` straight into a file in
n8n's container, the second copies your own certificate authority's certificate there, the third runs the command, and
the last removes the key file:

```sh
docker compose exec -T control /opt/rpa-control/entrypoint.sh control key create --pools erp | tail -n 1 | docker compose exec -T n8n sh -c 'umask 077 && cat > /tmp/rpa-control.key'
docker compose exec -T n8n sh -c 'cat > /tmp/rpa-ca.pem' < ~/rpa-trial-ca/ca.pem
docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --control https://rpa.example.com --control-key-file /tmp/rpa-control.key --control-ca-file /tmp/rpa-ca.pem --control-pool erp
docker compose exec n8n rm /tmp/rpa-control.key
```

Put RPA Control's one address in place of `https://rpa.example.com`. With a certificate from a public authority, leave
out the second line and `--control-ca-file /tmp/rpa-ca.pem`. These are the lines of
[step 7](../install/rpa-control.md#7-the-rpa-control-credential-in-n8n) of the RPA Control page.

The command works through n8n's own command line, so it needs no API key. It makes a key pair (its private key in
**RPA Step Signing**, its public key in **RPA Step Verification**), the RPA Control credential and the workflow
**RPA: Import and approve a bot**, and publishes it. **Signing** marks steps as approved: the bot runs only steps whose
signature the public key verifies. The n8n owner is the approver. Then it tests RPA Control from n8n's machine with the
RPA node's own test, and says:

```text
RPA Control is connected (credential "RPA Control" (id …)). The test said: …
```

When the test fails, the line starts `RPA Control is not connected yet`, followed by the reason and what to do. An RPA
Control credential your project has already is kept as it is, and the command says so
(`Your project has the RPA Control credential "<name>" (id <id>): it was kept as it is, ...`). n8n's command line cannot
test it, so the closing line starts `Whether RPA Control is connected is not known`: open the credential in n8n, which
tests it as it opens.

The last lines say what to do next and give the form's address. It ends in `/form/rpa-import`, or in a long id when
another form in your n8n has that address already (the command says so). Open it once, in your browser, and sign in to
n8n. The first time, n8n asks whether the form may use your n8n login: choose **Allow access**. Someone who may not run
the form's workflow sees n8n's own page `Authorization unavailable` instead. To set the form up by hand, import
`packages/n8n-nodes-rpa/templates/import-and-approve-a-bot.json`
([Templates](../reference/templates.md#set-it-up-by-hand)). Running the command again, its other options, an n8n
installed another way, and the way with an API key: [The setup command](../reference/operator.md#the-setup-command).

## 3. Install the Windows machine and record the bot

On the Windows machine, open **Windows PowerShell** as administrator (Start, type `Windows PowerShell`, right-click it,
**Run as administrator**). With a name with no DNS record, do item 1 of
[step 8 of the RPA Control page](../install/rpa-control.md#8-install-the-windows-machine) first: the line in the hosts
file. Then download the installer script and check it with the
[GitHub CLI](https://cli.github.com/), with the release's version in place of `<version>`:

```powershell
Set-Location $env:USERPROFILE\Downloads
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
Invoke-WebRequest -UseBasicParsing https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v<version>/Get-Rpa.ps1 -OutFile Get-Rpa.ps1
gh attestation verify Get-Rpa.ps1 --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v<version>
```

An administrator PowerShell starts in `C:\Windows\system32`: the first line downloads into your Downloads folder
instead. `<version>` is the version of the latest Windows release not marked Pre-release on the
[Releases page](https://github.com/jb-n8n/n8n-nodes-rpa/releases) (its tag is `desktop-v<version>`), such as
`0.4.0`. No GitHub CLI on this machine: [check it elsewhere](../install/windows.md#12-download-and-check-by-hand).

When `gh` says the verification succeeded, save the enrollment token of step 1 as the one line of a file beside the
script (`notepad token.txt`), copy your own certificate authority's certificate (`ca.pem`) there as `rpa-ca.cer`, then
install, and remove the token's file:

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt -ControlCa .\rpa-ca.cer
Remove-Item .\token.txt
```

`-ControlCa` pins that authority for RPA alone: Windows itself does not come to trust it
([step 8](../install/rpa-control.md#8-install-the-windows-machine)). With a certificate from a public authority, leave
out `-ControlCa .\rpa-ca.cer`.

The installer lists what it will change and asks you to type `YES`. It sets up the **unattended** mode: a Windows
service signs the bot user in when RPA Control sends a run and signs it out afterwards, so nobody needs to stay signed
in. Its last step enrolls the machine under the computer's name and prints
`This machine is enrolled with RPA Control as <name> in pool erp (machine id <id>).` On RPA Control's host,
`docker compose exec control /opt/rpa-control/entrypoint.sh control machines` lists it online
([step 9](../install/rpa-control.md#9-see-it-online)). The install's options, and what to do when the enrollment is
refused: [Windows guide](../install/windows.md#through-rpa-control).

Now record the bot on that machine:

1. Sign in to **your own administrator session** (not as the bot user). Open **RPA Recorder** from the Start menu. A
   narrow bar opens at the top right of the screen and says `Ready`.
2. Choose **Start an app…**, then **Browse…** and pick `C:\Program Files\RPA Runner\erp-demo\v1\ErpDemo.exe`. Choose
   **Start recording**. The bar says `Recording ErpDemo.exe · no steps yet`.
3. Do the work once, as the bot should do it: sign in as `clerk` with the password `demo1234`, choose `1000` in
   **Company code**, click **Search**, then **File → Export...** and **Save**. Each step shows on the bar as a
   sentence. The recorder does not read the password box: that step types a **secret**, which n8n supplies later.
4. To return a value to n8n, point at it in the app (for example the result count) and press **F9**. In the
   **Read a value** window, keep or change the **Output name**, then choose **Add read step**.
5. Choose **Finish**. The bar asks `Which of these change from run to run?`. Tick the company code, keep the suggested
   name, and choose **Continue**.
6. Choose **Save**. The bar saves the recording in `Documents\RPA recordings` and lists two things left to do.
7. Next to **1. Allow ErpDemo.exe on this machine**, choose **Allow this app…**. Windows asks for administrator rights,
   and the policy tool shows what it will allow and asks: type `y` and Enter. The **policy** is the list of apps the
   bot may start, kept on this machine.
8. Next to **2. Import the recording in n8n**, choose **Show the file**, copy the `.rpa-recording.json` file to the
   computer you use n8n from, and open the form there (step 4). With the compose stack this is the way: n8n answers on
   its own computer only, and its sign-in works only at `localhost`.

[Record a bot](record-a-bot.md) explains every stage of the bar.

### Open the import form from the Windows machine

**Open the import form** opens the form on the Windows machine and puts the file's path on the clipboard. It works
when the Windows machine reaches n8n at the address n8n gives itself. The first time, it asks for the form's address:
the one step 2 printed. Sign in to n8n in the browser that opens, and choose **Allow access** if n8n asks. The browser
may offer to save the password. Click **Bot file**, paste the path in the window that opens, and Enter.

With the compose stack, set two lines in `.env` on n8n's computer, with that computer's IP address on the network the
Windows machine is on, then run `docker compose up -d` (`docker compose --profile control up -d` with RPA Control), and
`docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`, which prints
the new address:

```bash
RPA_N8N_PUBLIC_URL=http://<n8n's IP address>:<RPA_N8N_PORT, default 5678>/
RPA_N8N_BIND_ADDRESS=<n8n's IP address>
```

`RPA_N8N_PUBLIC_URL` becomes n8n's address for its forms, approval links and sign-in (`N8N_WEBHOOK_URL` and
`N8N_EDITOR_BASE_URL`), and `RPA_N8N_BIND_ADDRESS` publishes n8n on that address instead of `127.0.0.1`. On n8n's
computer too, `http://localhost:<RPA_N8N_PORT, default 5678>` then no longer answers: open n8n at the
`RPA_N8N_PUBLIC_URL` address there as well. For an n8n installed another way, set `N8N_WEBHOOK_URL` and
`N8N_EDITOR_BASE_URL` to the address the Windows machine reaches it at. Caution: n8n is then open to everyone who
reaches that address, its sign-in page included, and over `http://` your n8n password crosses the network
unencrypted. Do it only on a network you trust, let only the Windows machine reach the port (a firewall), and for more
than a test put an HTTPS proxy in front of n8n and give its `https://` address. Without these settings, nothing
changes: n8n stays on `127.0.0.1`.

## 4. Import and approve

1. On the form (step 2 set it up, with its options), with the recording in **Bot file**, type `erp-line-items` in
   **Name for the steps**, and click **Submit**.
2. The next page, titled with the bot's name and version (`erp-line-items, version 1`), lists the steps by number.
   The lighter, grey steps are the ones the import added (a wait for each window, and one for the file the bot
   returns). Under **Which of these steps save, send or
   submit?**, keep **Click Save** ticked, and untick a step that does not save or send. Choose **Approve and sign**,
   then **Submit**.

   <img src="../images/import-review-page.png" alt="The Review and approve page for the ERP Demo recording: the numbered steps, the tick boxes and the decision" width="360">

3. The last page says `Approved and signed: erp-line-items version 1 is now the version that runs under that name.` The
   browser downloads `erp-line-items.workflow.json`, the workflow that runs the bot. The signed row records the email
   address of your n8n user as **approvedBy**. Someone not on **Sign steps → Approver Allowlist** cannot approve: the last page says
   `Sign Steps refused` and nothing is signed. The bot types a password, so the page ends with what to copy into the
   credential that holds it: `Credential: RPA Secret Variables`, `Name: password`, `May Be Typed Into: ErpDemo.exe`.
   It never asks for the password itself.

## 5. Run it

1. In n8n, create a workflow, **⋯ → Import → From File**, and pick `erp-line-items.workflow.json`, in the
   **Downloads** folder of the computer you approved on.
2. The RPA node is named after your bot (here **erp-line-items**), as is the workflow. It comes set for RPA Control:
   **Desktop Connection** is **Through RPA Control**, **Machine or Pool** is **A Pool**, **Pool Name** is `erp` and
   the **RPA Control** credential of step 2 is picked. The setup command put that credential and the pool
   (`--control-pool erp`) on the import form, and the form passes them on. Without `--control-pool`, **Pool Name** is
   empty: type the pool there.

   **Wait for a Free Machine (Seconds)** is how long a run waits when every machine of the pool is busy: 300 by
   default, at most 3,600. A run lasts at most 10 minutes, the wait included. A machine takes the next waiting run a
   few seconds after the last one ended: its runner closes that run's apps first, and stops one that is still open
   after 3 seconds, so unsaved work in it is lost.
3. Its **RPA Step Verification** credential is already picked too, the same way. Its **Runs On** is **A Windows desktop app**, so the node shows only the three slots a desktop bot
   uses, and no **Start URL**. Its **Steps From** is **An Approved Bot**: on each run it gets the approved version of
   the bot from **RPA: Approved steps**, already picked in **Approved Steps Workflow**.
4. The last slot is yours: the password. On that node, create an **RPA Secret Variables** credential and copy into it
   the three values the last page and the gold note give: one variable named `password`, with the value `demo1234`,
   and `ErpDemo.exe` in its **May Be Typed Into**, which keeps the password to this app. **Options → Variables** already holds
   the company code you ticked, starting with the value you recorded. The credential is named
   `RPA Secret Variables account` unless you rename it. A later bot's workflow file names that credential, and n8n
   selects it by itself when exactly one has that name: add the later bot's variables to it.
5. Run the workflow (the **Execute** button at the bottom of the canvas). RPA Control gives the run a free machine of
   the pool `erp`. Nobody needs to be signed in there: the service signs the bot user in, ERP Demo opens, works and
   closes, and the bot user is signed out again. The output holds the values you read with F9 under `values`, the
   exported file in the **Binary** tab, and `machine`, the machine that ran it.

The first run after a quiet time waits while Windows signs the bot user in, about 5 to 20 seconds. When a run fails,
its message says why: [Through RPA Control](../reference/errors.md#through-rpa-control) lists the errors, and on the
machine `rpa status` and its logs say more ([Windows guide](../install/windows.md#11-when-something-fails)).

Each run writes one row to the `playwright_runs` Data Table (**Log run**). A failed run writes its error code there
(**Log failed run**) and then stops at **Stop and Error**, so it shows as failed under **Executions**. To run the bot
on a schedule, open **On a schedule**, set the time, turn the node on, and **Publish** the workflow. To be told when a
scheduled run fails, choose an Error Workflow in the workflow's settings.

## When the app changes

After an update of the app, a step may no longer find its control: the run fails `drift_detected` and names the step.
To let the bot repair itself, follow the note on the RPA node: turn on **AI Repair**, connect a chat model to the
**Model** input that then appears, and write the **Goal** in plain words (for example "Export the line items of
company 1000 for 2026 as a CSV file"), then send its **Repaired Steps** output to **RPA: Approve by email**. Repair
stays off until you do.
The `desktop-bot-with-repair` workflow pattern has this wiring ready, and keeps repair off while a repaired version
waits for you ([Workflow patterns](../../AGENTS.md#workflow-patterns)). When the repair stops before a step that
saves, sends or submits (or a changed command it may not click before approval, below), the work of that run was not
done: nothing comes out on **Data**, the pattern ends the run as failed with why, and the approval does not run the
bot. Once you approve, the next run uses the new version. A run that fails while that version waits says first, in its
message and its run log row, that the version waits for your approval.

The next run that fails asks the model once. It looks at the app's window, as a list of its controls and as a
screenshot on which password fields and the values the bot typed are covered black (turn **Options → Show the Model
Screenshots** off to send none), points the failed steps at
the controls they moved to, starts the app again and replays the steps to prove them, without running anything that
looks like a save. The result is the next version of the steps, which waits for you: the approval email lists every
step, says which ones changed from your approved version, were added or were taken out, compared with that version
itself (or, when it cannot be compared, which ones the repair reports it changed or added), and which ones it proved,
and you tick the steps that save, send or submit again. Ticks start from your approved version on the steps it did not change. Once you approve, the next run
uses the new version without the model. A repair that fails is not tried again until you approve a new version,
change the Goal, or change **Options → AI Repair Reset Key**. Details: [Steps](../reference/steps.md#ai-repair).

The repair clicks a new command before you approve it only when the runner's policy lists write controls of the app,
and then it may click any command the policy does not list. So an administrator lists every control of the app that
changes data, whatever its label, including ones you never clicked while recording, with `rpa policy apply`
([Windows guide](../install/windows.md#8-allow-your-own-app)); **Allow this app…** adds only the buttons you
recorded, and a partial list is not enough. While the policy lists none, the repair stops at the first changed command
and the approval email and the **Repaired Steps** item say so (`stopReason` `no_write_control`).

## One Session for All Items

Each input item of **Run steps** is one run: the machine signs the bot user in, the app starts, the steps run, and the
app closes. For many items, such as one invoice per row of a spreadsheet, turn on **One Session for All Items** on the
**Run steps** node (it shows unless **Runs On** is **A browser**). Then every input item runs in one session on one
machine: one sign-in, one start of the app, then the steps once per item with that item's **Options → Variables**,
and one output item per input item, in order.

- The steps run once per item from where the previous item left the app, so write them to end where they start:
  for example, open a record from the main window, change it, save it and close it again.
- Only **Options → Variables** may differ between items, or nothing runs and the node says which item differs. An
  item's data never sends the session to another machine or another app.
- The session stops at the first failed item: after a failure nobody knows what the app shows (a dialog, a
  half-filled form, a save that went through), so no later item runs blind. The items before it keep their results,
  and every item after it fails with `not_started` (`submitted` is false: none of its steps ran), so you can run
  those again.
- One time limit covers the whole session: **Options → Max Seconds** (plus the wait for a free machine through RPA
  Control), at most 10 minutes in all.
- Not with **AI Repair** and not with steps that return a file (`expectFile`): both are refused before anything
  connects.

What must be the same for every item, what a dropped connection does, how to run the rest after a failure, and when a
work queue fits better: [Many items and long work](long-work.md).

## One machine on n8n's network: the direct connection

Here n8n connects to one Windows machine on TCP port 8765, with a **Connection Line**: one line of text with all n8n
needs to reach the machine, its address, a token and its certificate's fingerprint. The bot user stays signed in on
that machine (automatic sign-in), because running with nobody signed in needs RPA Control. Choose it for:

- a first look on one machine: it takes about a third of the commands of RPA Control;
- Windows 10 or 11, which RPA Control does not take;
- the browser on the Windows machine (`-WithBrowser`): a machine that dials out to RPA Control has no browser;
- the authenticator-code workflow of [One bot, many accounts](many-accounts.md#when-the-site-sends-a-one-time-code),
  which was not tried through RPA Control.

Each further machine then needs a port rule, its own credential in n8n and its bots set to that credential by hand,
and a runner does one run at a time. For more machines, use RPA Control.

1. **n8n.** Start the compose stack without RPA Control, as
   [step 1 of the browser bot guide](browser-bot.md#1-start-n8n-and-the-browser) does. `./quickstart.sh` starts it and
   creates the owner account. By hand, create the owner account at http://localhost:5678. n8n must reach the Windows
   machine on TCP port 8765: note n8n's IP address as the Windows machine sees it.
2. **The Windows machine.** Download and check `Get-Rpa.ps1` as in [step 3](#3-install-the-windows-machine-and-record-the-bot),
   then install it with your n8n's address after `-AllowFrom`:

   ```powershell
   Set-ExecutionPolicy -Scope Process Bypass -Force
   .\Get-Rpa.ps1 -AllowFrom <n8n's IP address> -AutoSignIn
   ```

   `-AllowFrom` takes an IP address, or a range such as `10.0.0.0/24`, not a host name. `-AutoSignIn` has Windows sign
   the bot user in at every start ([Signing in](../install/windows.md#4-signing-in)). The install ends with
   `RPA is installed.`, what is installed and `Next:`: restart the machine. About a minute after the bot user's desktop
   shows, print the Connection Line, which starts `rpa-runner://`, in an administrator PowerShell:
   `& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens`. A line below it says which address it holds. If
   n8n reaches the machine by another name or address (a NAT, a tunnel), add `-Address <that name or address>`
   ([Connect n8n](../install/windows.md#6-connect-n8n) says which address it takes). Keep the window open.
3. **The setup command, with the line.** In the repository folder:

   ```bash
   docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --windows
   ```

   It asks `Paste the Connection Line, which starts with rpa-runner:// (not shown), or press Enter to skip:`. Paste the
   line: the terminal shows nothing. Then close the PowerShell window on Windows, as the line holds a token. The command
   makes what step 2 lists, with an **RPA Desktop Runner** credential in place of RPA Control, which it puts on
   **Import steps** of the form. It tests the machine from n8n's machine, and checks the certificate's fingerprint
   before it sends the token. Among its last lines:

   ```text
   The Windows machine is connected. The test said: Connected to the desktop runner (its Windows session is ready for a run).
   ```

   When the machine does not answer, or the line is wrong, they say `The Windows machine is not connected yet.`, the
   reason and what to do, and the command asks once for a corrected line, such as one printed again with `-Address`.
4. **The bot.** Record it, import it and approve it as in steps 3 and 4. Then run it as in step 5, without the four
   field changes: the workflow the form hands over has **Desktop Connection** **Direct**, and its **RPA Desktop
   Runner** is already picked. If a run fails with `runner_unavailable`, run it again, then see the
   [Windows guide](../install/windows.md#11-when-something-fails).

**A second Windows machine.** Run the command again with `--windows` and paste that machine's line. As your project
has an RPA Desktop Runner already, it asks `Is the line for <address>:8765 another Windows machine (a), or a new line
for "RPA Desktop Runner" (s)? Enter changes nothing:`. `a` makes a credential of its own, named
`RPA Desktop Runner (<address>)` (with its port when it is not 8765), and tests it: pick it on the RPA node of each
bot that runs there. The first machine's credential is not touched, so its bots stay on it. `s` is for the same machine
at a new address or with new tokens: the new line is tested first, and replaces the old one only when the test reaches
the machine. Credentials made by hand, and the other options: [The setup command](../reference/operator.md#the-setup-command).

## Moving from the direct connection to RPA Control

A machine installed directly does not switch to dial out in place. On Windows Server, remove RPA with
`Uninstall-Rpa.ps1` and install it again with `-ControlUrl` and an enrollment token, as in
[step 3](#3-install-the-windows-machine-and-record-the-bot). It then runs unattended, with nobody signed in. A
machine that dials out has no browser, so browser work it did runs in the browser service. Then
`npx n8n-nodes-rpa machines migrate` switches the workflows that reach it directly to RPA Control, by the machine's
name: [Moving from a direct runner](../reference/operations.md#moving-from-a-direct-runner).

## Next

- More machines in the pool: one token each (`control token --pool erp`, or one with `--uses` for several), and the
  install of step 3, or the [MSI](../install/windows-fleet.md) for many. Nothing changes in n8n. A run may go to any
  machine of the pool, so install and allow the app on each of them.
- Your own app: install it for all users, record it the same way, and allow it with **Allow this app…**, which also
  protects the buttons you clicked that save, send or post and have an id of their own, such as Post. The standard
  buttons of Windows dialogs (the Save of a Save As dialog, OK, Yes) are not protected. To protect other buttons or keys, an administrator lists them in the
  policy ([Windows guide](../install/windows.md#8-allow-your-own-app)).
- Change a value per run: map **Options → Variables** from an earlier node, such as a spreadsheet row.
- Change the company code you ticked: it is a run variable, so set it in the RPA node's **Options → Variables**, not
  on the import form's values page, which shows it without a field.
- Who may hold the secret variables, and how approval works: [Security](../reference/security.md).
- What works with your app's technology (WinForms, Win32, WPF, WebView2): [Desktop support](../reference/desktop-support.md).
