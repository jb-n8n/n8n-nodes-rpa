# Your first Windows desktop bot

This guide installs RPA on a Windows machine, sets n8n up for it with one command, records a bot in a Windows app,
approves it, and runs it from n8n with nobody signed in to Windows. It uses **ERP Demo**, a small sample app that comes
with the package. Plan for about 30 minutes.

## What you need

- **n8n** with the RPA node, version 0.2.0 or later. The quickest way is the compose stack in this repository (skip
  this if you have it from the browser guide): in the repository folder,
  `test -f .env || printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env`,
  then `docker compose up --build -d`. `test -f .env ||` keeps a `.env` you have: new keys would leave a running n8n
  unable to start with the credentials it saved. Open http://localhost:5678 and create the owner account. When n8n
  offers its own Assistant, choose **Set up later in Settings**.
- **A Windows Server 2019 or later machine** (a virtual machine is fine) with an administrator account. n8n must reach
  it on TCP port 8765 (the runner). Note n8n's IP address as the Windows machine sees it.
- The app your bot drives, installed for all users under `C:\Program Files`. ERP Demo already is.

Two words first. The **bot user** is the Windows account the bots work as (`rpa-runner`). A **Connection Line** is one
line of text with all n8n needs to reach the Windows machine: its address, a token and its certificate's fingerprint.

## 1. Install RPA on Windows

On the Windows machine, open **Windows PowerShell** as administrator (Start, type `Windows PowerShell`, right-click it,
**Run as administrator**). Download the installer script and check it with the [GitHub CLI](https://cli.github.com/),
with the release's version in place of `<version>`:

```powershell
Set-Location $env:USERPROFILE\Downloads
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
Invoke-WebRequest -UseBasicParsing https://github.com/jb-n8n/n8n-nodes-rpa/releases/download/desktop-v<version>/Get-Rpa.ps1 -OutFile Get-Rpa.ps1
gh attestation verify Get-Rpa.ps1 --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/desktop-release.yml --source-ref refs/tags/desktop-v<version>
```

When `gh` says the verification succeeded, run it, with your n8n's address after `-AllowFrom` (no GitHub CLI on
this machine: [check it elsewhere](../install/windows.md#12-download-and-check-by-hand)):

```powershell
Set-ExecutionPolicy -Scope Process Bypass -Force
.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>
```

An administrator PowerShell starts in `C:\Windows\system32`: the first line downloads into your Downloads folder
instead. `<version>` is the version of the latest Windows release not marked Pre-release on the
[Releases page](https://github.com/jb-n8n/n8n-nodes-rpa/releases) (its tag is `desktop-v<version>`), or a beta's such
as `0.3.0-beta.1` to try it. `-AllowFrom` takes an IP address, or a range such as `10.0.0.0/24`, not a host name.

The installer lists what it will change and asks you to type `YES`. On Windows Server it sets up the **unattended**
mode: a Windows service signs the bot user in when n8n connects and signs it out afterwards, so nobody needs to stay
signed in. It ends with `RPA is installed.`, what is installed, `Next:`, and a question:
`Show the Connection Line now, to paste into the setup command? (y/N)`.

Type `y`. It prints the Connection Line with its token: keep the window open for step 2. The line starts
`rpa-runner://`. Its address is the name or address you gave the installer (it asks for one when n8n is outside this
machine's private network), else the one this machine has towards the n8n address you gave `-AllowFrom`, and the line
below it says which. If you answered no, or n8n reaches the machine by another name or address (a NAT, a tunnel), print
it in the same PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens`, with `-Address <that name or address>` if needed.

## 2. Set up n8n with one command

One command makes the **import form**, where you upload a bot, read its steps and approve them, and connects the
Windows machine. With the compose stack, run it inside the n8n container, in the repository folder. Nothing to
install, and no API key: it works through n8n's own command line.

```bash
docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --windows
```

For an n8n you installed another way, with the node installed from **Settings → Community nodes**, run it where n8n
runs, as the user n8n runs as, for example
`docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --windows`.
Its first lines say which way it took and why. Before it changes anything it checks that n8n's command line works on
the database of the n8n that runs there. As another user, or with another `HOME`, it would not, and it stops and says
so.

It asks for the Windows machine's line: paste the `rpa-runner://` line at `Paste the Connection Line, which starts
with rpa-runner:// (not shown), or press Enter to skip:`. The terminal shows nothing while you paste. Close the
PowerShell window on Windows afterwards: the line holds a token.

The command creates the **RPA Desktop Runner** credential with the line, a key pair (its private key in **RPA Step
Signing**, its public key in **RPA Step Verification**), and the workflow **RPA: Import and approve a bot**, with the
runner and RPA Step Verification on its node **Import steps** and RPA Step Signing on **Sign steps** only, and
publishes it, with **RPA: Approved steps**, which the workflow the form hands over calls for the approved steps. **Signing** marks steps as approved: the bot runs only steps whose signature the public key verifies. The n8n owner is the approver (`--approver` names another).
Then it tests the Windows machine with the RPA node's own test, the one n8n runs when you open the credential: it
connects from n8n's machine and checks the certificate's fingerprint before it sends the token. It prints:

```text
Setting up n8n for RPA through n8n's own command line: no API key is needed.
Made "RPA Step Signing", "RPA Step Verification", "RPA Desktop Runner" and the form "RPA: Import and approve a bot".

The import form is ready.
  Sign-in:    your n8n login. The first time, n8n asks whether the form may use it: choose Allow access.
  Approvers:  you@example.com. Only the n8n users on "Sign steps" → Approver Allowlist may approve: add others there in n8n.
  Signing key: a key pair made by this run, Key ID approvals-<date>, fingerprint …. Its private key is in "RPA Step Signing" (id …), on "Sign steps" only; n8n never shows it. Its public key is in "RPA Step Verification" (id …), which the workflows the form hands over check approvals with (Run steps never holds RPA Step Signing). If your instance policy lists trusted keys (signing.trustedKeys), add this one: npx n8n-nodes-rpa keys trust … --policy-file <the policy file>
The Windows machine is connected. The test said: Connected to the desktop runner (its Windows session is ready for a run).
  Agent entry: "RPA: Coding agent access" (id …), for a coding agent through the n8n MCP (the only RPA workflow it sees).
Next: open the address below. Upload a bot file (an RPA recording, a UiPath project, a Chrome Recorder export, Playwright code or a step document), name the steps and submit. Then review the steps and approve them.
  Address:    http://localhost:5678/form/rpa-import
```

The address ends in `/form/rpa-import`, or in a long id when another form in your n8n has that address already (the
command says so). When the machine does not answer, or the line is wrong, the last lines say
`The Windows machine is not connected yet.`, the reason and what to do, and the command asks once for a corrected line,
such as one printed again with `-Address`. `--verbose` prints every step the command takes.

**A second Windows machine.** Run the command again with `--windows` and paste that machine's line. As your project has
an RPA Desktop Runner already, it asks `Is the line for <address>:8765 another Windows machine (a), or a new line for
"RPA Desktop Runner" (s)? Enter changes nothing:`. `a` makes a credential of its own, named
`RPA Desktop Runner (<address>)` (with its port when it is not 8765), and tests it: pick it on the RPA node of each bot that runs there. The first
machine's credential is not touched, so its bots stay on it. `s` is for the same machine at a new address or with new
tokens: the new line is tested first, and replaces the old one only when the test reaches the machine.

If you made an RPA Desktop Runner credential in n8n already, leave out `--windows`: the command picks it when your
project has only that one, and puts it on **Import steps** of a form that has none (it never replaces one that is set). It does the same with your project's only **RPA Browser**. With several, add `--desktop-runner "<its name>"`. It never reads a credential's
values. It uses your project's **RPA Step Signing** credential whatever its name (n8n names one made by hand
`RPA Step Signing account`), and names it in the `Signing key:` line. With several, it asks which at a terminal, or
takes `--signing-key "<its name>"`: bots signed with one key do not run with another. The same goes for **RPA Browser**.
A signing key it finds is kept as it is, also an HMAC key (0.2): the line says so, and `--replace-signing-key` makes a
key pair in its place. It overwrites an HMAC key, which nothing shows again: have that key at hand first, as
[From 0.2 to key-pair approvals](../reference/security.md#from-02-to-key-pair-approvals) says. There is no copy of
the private key to keep: it is only in RPA Step Signing, the setup command never prints it, and the file
`keys rotate --out` writes is deleted once pasted. n8n's own backup protects it, n8n's database with
`N8N_ENCRYPTION_KEY` kept apart from it: without that backup, a lost n8n means a new key pair and every bot approved
again ([sign it again](move-a-bot.md#change-an-approved-bot-or-sign-it-again)).
Run the command again at any time: it reuses only what your own project owns, and asks first about what it finds in
another project. A form it made, or RPA 0.1.0 made, that differs from this version's template, for example after an
upgrade, is listed by what differs, with the question `Update this form to this version? (y/N)`. `--form-login basic` serves approvers with
no n8n account. To set the form up by hand, import `packages/n8n-nodes-rpa/templates/import-and-approve-a-bot.json`
([Templates](../reference/templates.md#set-it-up-by-hand)).

Open the form's address once, in your browser, and sign in to n8n. The first time, n8n asks whether the form may use
your n8n login: choose **Allow access**. Someone who may not run the form's workflow sees n8n's own page
`Authorization unavailable` instead.

### No shell on n8n's machine: with an API key

Where you cannot run a command as n8n's user on n8n's machine, run `npx n8n-nodes-rpa@<version> setup --url <n8n address>`
(Node.js 22.12 or later) anywhere, with the version of the RPA node in your n8n (**Settings → Community nodes**) in place
of `<version>`: without one, npx runs whatever version npm has as the latest. It uses n8n's public API and asks for an
API key. `--api-key` takes this way also
where the other would work, and `--no-api-key` refuses it. Away from n8n's machine, such as on a Mac, it always takes
this way.

1. In n8n, make an API key: **Settings → n8n API → Create API key**. Leave **Scopes** on **All**, and set
   **Expiration** to **7 days**, the shortest in its list. The stricter way: under **Scopes**, choose **Custom** and
   tick only `workflow:create`, `workflow:read`, `workflow:update`, `workflow:delete`, `workflow:list`, `workflow:activate`, `credential:create`, `credential:read`, `credential:update`, `credential:delete`, `credential:list`, `user:read`, `dataTable:list`, `dataTableRow:read` (the last two only check a 0.2 signing key against the stored approvals when `--replace-signing-key` replaces it).
2. Run the command and paste the key when it asks `n8n API key (not shown):`.
3. Revoke the key when the command is done: **Settings → n8n API**, the key's **⋯**, **Revoke**. Its last lines say so.

This way, n8n tests the RPA Desktop Runner, and the last lines say whether the Windows machine is connected, as above.
A new line for a credential you have is tested first, in a credential of its own that the command deletes again: it
replaces the old line only when n8n's test reaches the machine.

## 3. Record the bot

1. On the Windows machine, sign in to **your own administrator session** (not as the bot user). Open **RPA Recorder**
   from the Start menu. A narrow bar opens at the top right of the screen and says `Ready`.
2. Choose **Start an app…**, then **Browse…** and pick `C:\Program Files\RPA Runner\erp-demo\v1\ErpDemo.exe`. Choose
   **Start recording**. The bar says `Recording ErpDemo.exe`.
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
   computer you use n8n from, and open the form there (step 4). With the compose stack as step 1 of the browser guide
   starts it, this is the way: n8n answers on its own computer only, and its sign-in works only at `localhost`.

[Record a bot](record-a-bot.md) explains every stage of the bar.

### Open the import form from the Windows machine

**Open the import form** opens the form on the Windows machine and puts the file's path on the clipboard. It works
when the Windows machine reaches n8n at the address n8n gives itself. The first time, it asks for the form's address:
the one step 2 printed. Sign in to n8n in the browser that opens, and choose **Allow access** if n8n asks. The browser
may offer to save the password. Click **Bot file**, paste the path in the window that opens, and Enter.

With the compose stack, set two lines in `.env` on n8n's computer, with that computer's IP address on the network the
Windows machine is on, then run `docker compose up -d` and the command of step 2 again (it prints the new address):

```bash
RPA_N8N_PUBLIC_URL=http://<n8n's IP address>:<RPA_N8N_PORT, default 5678>/
RPA_N8N_BIND_ADDRESS=<n8n's IP address>
```

`RPA_N8N_PUBLIC_URL` becomes n8n's address for its forms, approval links and sign-in (`N8N_WEBHOOK_URL` and
`N8N_EDITOR_BASE_URL`), and `RPA_N8N_BIND_ADDRESS` publishes n8n on that address instead of `127.0.0.1`. On n8n's
computer too, `http://localhost:<RPA_N8N_PORT, default 5678>` then no longer answers: open n8n at the
`RPA_N8N_PUBLIC_URL` address there as well. For an n8n
installed another way, set `N8N_WEBHOOK_URL` and `N8N_EDITOR_BASE_URL` to the address the Windows machine reaches it
at. Caution: n8n is then open to everyone who reaches that address, its sign-in page included, and over `http://`
your n8n password crosses the network unencrypted. Do it only on a network you trust, let only the Windows machine
reach the port (a firewall), and for more than a test put an HTTPS proxy in front of n8n and give its `https://`
address. Without these settings, nothing changes: n8n stays on `127.0.0.1`.

## 4. Import and approve

1. On the form (step 2 set it up, with its options), with the recording in **Bot file**, type `erp-line-items` in
   **Name for the steps**, and click **Submit**.
2. The next page, **Review and approve**, lists the steps by number. The lighter, grey steps are the ones the import
   added (a wait for each window, and one for the file the bot returns). Under **Which of these steps save, send or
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
2. The RPA node is named after your bot (here **erp-line-items**), as is the workflow. Its **RPA Desktop Runner** and **RPA Step
   Verification** credentials are already picked: the setup command put them on the import form, and the form passes them
   on. Its **Runs On** is **A Windows desktop app**, so the node shows only the four slots a desktop bot uses, and no
   **Start URL**. **RPA Step Signing** stays empty. **Signature** and **Approved By**, which the import sets, are on the node's **Settings** tab.
3. The third slot is yours: the password. On that node, create an **RPA Secret Variables** credential and copy into it
   the three values the last page and the gold note give: one variable named `password`, with the value `demo1234`,
   and `ErpDemo.exe` in its **May Be Typed Into**, which keeps the password to this app. **Options → Variables** already holds
   the company code you ticked, starting with the value you recorded. The credential is named
   `RPA Secret Variables account` unless you rename it. A later bot's workflow file names that credential, and n8n
   selects it by itself when exactly one has that name: add the later bot's variables to it.
4. Run the workflow (the **Execute** button at the bottom of the canvas). On the Windows machine nobody needs to be
   signed in: the service signs the bot user in, ERP Demo opens, works and closes, and the bot user is signed out
   again. The output holds the values you read with F9 under `values`, and the exported file in the **Binary** tab.

The first run after a quiet time waits while Windows signs the bot user in, about 5 to 20 seconds. If it fails with
`runner_unavailable`, run it again, then see the [Windows guide](../install/windows.md#11-when-something-fails).

Each run writes one row to the `playwright_runs` Data Table (**Log run**). A failed run writes its error code there
(**Log failed run**) and then stops at **Stop and Error**, so it shows as failed under **Executions**. To run the bot
on a schedule, open **On a schedule**, set the time, turn the node on, and **Publish** the workflow. To be told when a
scheduled run fails, choose an Error Workflow in the workflow's settings.

## When the app changes

After an update of the app, a step may no longer find its control: the run fails `drift_detected` and names the step.
To let the bot repair itself, follow the note on the RPA node: connect a chat model to its **Model** input, turn on
**AI Repair** and write the **Goal** in plain words (for example "Export the line items of company 1000 for 2026 as a
CSV file"), then send its **Repaired Steps** output to **RPA: Approve by email**. Repair stays off until you do.

The next run that fails asks the model once. It looks at the app's window, as a list of its controls and as a
screenshot on which password fields and the values the bot typed are covered black (turn **Options → Show the Model
Screenshots** off to send none), points the failed steps at
the controls they moved to, starts the app again and replays the steps to prove them, without running anything that
looks like a save. The result is the next version of the steps, which waits for you: the approval email lists every
step, says which ones the repair changed or added and which ones it proved, and you tick the steps that save, send or
submit again. Ticks start from your approved version on the steps it did not change. Once you approve, the next run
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
- Only **Options → Variables** may differ between items. The steps and their approval, **Desktop Connection**, the
  machine or pool, the credentials, **Max Seconds**, **Timeout** and the secret variables must be the same for every
  item, or nothing runs and the node says which item differs. An item's data never sends the session to another
  machine or another app.
- The session stops at the first failed item: after a failure nobody knows what the app shows (a dialog, a
  half-filled form, a save that went through), so no later item runs blind. That item fails as one run would, with
  `submitted` when a write went out. The items before it keep their results, and every item after it fails with
  `not_started` (`submitted` is false: none of its steps ran), so you can run those again.
- One time limit covers the whole session: **Options → Max Seconds** (plus the wait for a free machine through RPA
  Control), at most 10 minutes in all. An item starts only while the time left is at least what the slowest item so
  far took; the rest fail with `not_started`. For more items than fit, split them over several executions, or put
  them in queue items that each execution takes a share of.
- Not with **AI Repair** (a repair starts the app afresh in a run of its own) and not with steps that return a file
  (`expectFile`): the items share one export folder, so an item could get an earlier item's file. Both are refused
  before anything connects.
- Through RPA Control the session is one connection, one machine and one channel. A dropped connection that resumes
  goes on unseen and sends no step twice. One that cannot resume ends the session: the item under way says its
  outcome is unknown and names the machine, and the items after it are `not_started`.

How to run the rest after a failure, and when a work queue fits better: [Many items and long work](long-work.md).

## Through RPA Control

This guide connects n8n to one machine directly. For a pool of machines, or machines n8n cannot reach (behind a NAT,
in another network), the machines dial out to RPA Control instead, and nothing has to reach them:
[Desktop bots through RPA Control](../install/rpa-control.md). A bot made here runs there too: on its **Run steps**,
set **Desktop Connection** to **Through RPA Control**, the pool in **Pool Name**, and pick the RPA Control credential.

## Next

- Your own app: install it for all users, record it the same way, and allow it with **Allow this app…**, which also
  protects the buttons you clicked that save, send or post and have an id of their own, such as Post. The standard
  buttons of Windows dialogs (the Save of a Save As dialog, OK, Yes) are not protected. To protect other buttons or keys, an administrator lists them in the
  policy ([Windows guide](../install/windows.md#8-allow-your-own-app)).
- Change a value per run: map **Options → Variables** from an earlier node, such as a spreadsheet row.
- Change the company code you ticked: it is a run variable, so set it in the RPA node's **Options → Variables**, not
  on the import form's values page, which shows it without a field.
- Who may hold the secret variables, and how approval works: [Security](../reference/security.md).
- What works with your app's technology (WinForms, Win32, WPF, WebView2): [Desktop support](../reference/desktop-support.md).
