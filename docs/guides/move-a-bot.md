# Move a bot you already have

You can bring a bot over from a UiPath project, a recording of a website, Playwright code, a recording of a Windows
app, or steps you wrote. Each becomes a draft step list that a person reviews and approves on n8n's **Import a bot**
form before it runs. An import is a head start, not a full translation: the form and the import's report say what
was left out.

There is no importer for **Power Automate Desktop**. The [table below](#from-power-automate-desktop) maps its actions
to n8n.

## The import form

Template **RPA: Import and approve a bot** (`packages/n8n-nodes-rpa/templates/import-and-approve-a-bot.json`) is a form
in front of the node's **Import Steps** operation. Set it up once, with one command, run where n8n runs, as n8n's user.
In the compose stack:

```sh
docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup
```

There it works through n8n's own command line and needs no API key. Where you cannot run a command on n8n's machine,
`npx n8n-nodes-rpa@<version> setup --url <n8n address>` (Node.js 22.12 or later, `<version>` the RPA node's version in
your n8n) asks for an API key instead
([how](desktop-bot.md#no-shell-on-n8ns-machine-with-an-api-key)).

It creates a key pair (**RPA Step Signing** holds its private key, **RPA Step Verification** its public key) and the
workflow, and publishes it. The form opens with your n8n sign-in: it
has no password of its own. An email address goes on **Sign steps → Approver Allowlist**: the n8n owner's (with an API
key, the key's owner's), or `--approver`. It prints the form's address. For approvers with no n8n account, `--form-login basic` gives the form a
user name and password instead, printed once. For browser bots, add
`--browser-url <ws-url>` with the browser service's token in `RPA_BROWSER_TOKEN`: it creates **RPA Browser** and
picks it on **Import steps**. With a Connection Line it creates **RPA Desktop Runner**. It puts **RPA Step Verification** and
the desktop runner on **Import steps** too, in two slots marked "only passed on to the workflow file": the import never
reads them, it writes their name and id into the workflow it hands over. A bot that signs in also needs an
**RPA Site Login** on **Import steps** and **Sign steps**. Make it in n8n first, then add `--site-login "<its name>"`:
the command picks that one of your project by its name, and never makes one or reads its values. For a site on this
computer or your own network, `--allow-private-network` turns on **Allow Private Network** on **Import steps**. On a
workflow there already, the command sets these, and the RPA Browser, only where the form has none, and says so: one
that is set is never replaced, and the command says what to set on it in n8n. With `--browser-url`, an RPA Browser you
have keeps its address and token unless, with an API key, you answer `y` at a terminal, after the new ones pass the node's own test (where it cannot run, after a second `y`); only those two change. After an upgrade, it offers to bring a form it made, or RPA 0.1.0 made, up to date in place, keeping what you set on it. A bot that signs in with many accounts needs only one Site Login: see [One bot, many accounts](many-accounts.md). The
[desktop bot guide](desktop-bot.md#2-set-up-n8n-with-one-command) shows the output, and
[Templates](../reference/templates.md#set-it-up-by-hand) the way by hand.

<img src="../images/import-form.png" alt="The Import a bot form: a file, an optional source and a name for the steps" width="360">

Then, for each bot:

1. Upload the file. **Source** works it out from the file name, or choose it. Give the steps a **Name**: they are
   saved and run under that name.
2. The next page, **The file it downloads**, comes for every upload but an RPA recording or a step document (a step
   document's download steps carry their own checks). For a bot that downloads a file in a browser, give the file
   name pattern and the required columns: the replay checks that the bot gets that file. Leave both empty when the
   bot downloads nothing in a browser, or when a desktop app saves the file (a UiPath project's Save dialog becomes
   the step that returns it).
3. The import runs browser steps once and replays them in a fresh browser with every write blocked. Desktop steps are
   not replayed.
4. **Review and approve** shows each step list: what it opens, whether it signs in, and the numbered steps. When the
   import left a step out, a **Left out by the import** block lists it. Choose **Approve and sign** or **Reject**. The
   n8n user who submits this page is the approver: they must be on **Sign steps → Approver Allowlist**, or nothing is
   signed. The row records their n8n user's email address.
5. The last page says what was signed, and counts the values removed as secrets and the steps not translated. It
   downloads the workflow that runs the bot. When nothing was signed (rejected, the approver is not on the list, or no
   step list passed the replay), it offers no workflow file and does not say one downloads. For a UiPath project, notes in that workflow show what was not
   translated, such as a credential lookup. A log message is dropped without a note. Import the workflow in n8n. Its
   RPA credentials are the ones the import used, already picked by name and id (never a value): check them, pick any
   other credential its notes name, and run it (the **Execute** button at the bottom of the canvas). Each run writes a
   row to the `playwright_runs` Data Table, and a failed run shows as failed under **Executions**.

To have a second person approve by email instead, follow the template's **Approval by email** note. The
[desktop bot guide](desktop-bot.md) walks the whole path with a recording.

**What is never imported.** A value typed into a password, PIN, secret or code field, or equal to the Site Login's
username or password, is removed. A browser sign-in becomes one `signIn` step that types the **RPA Site Login**'s
values, so a bot that signs in needs a Site Login on **Import steps**. Without one, the import says
`The recording signs in: attach an RPA Site Login so the import can sign in without the typed password.`

**When the sign-in is refused.** If the sign-in stops at a page the Site Login does not list, the form shows **Add the
login page**: add the address it names under **Pages Where the Password May Be Typed**, then choose **Import again**.
If a step is blocked because the site posts to read (SAP pages do), the message names the request: add it under
**Requests That Only Read** ([Security](../reference/security.md#sites-that-post-to-read)).

**When the site posts.** The import's test run never sends a write: it stops it and lists it on the review page
(`Step 7 sends POST portal.example.com/export.asp`), where you tick the ones the bot needs
([Allowed requests](../reference/steps.md#allowed-requests)). With a Site Login, a ticked request must also be in its
**Forms It May Submit**, unless you turn on its **Approvers May Allow Requests**.

## From UiPath

Zip the project folder (the one with `project.json`), or pick one `.xaml` workflow, and upload it.

**What comes over:**
- Browser and desktop UI activities: Click (a double click becomes `doubleClick`), Type Into, Select Item, Check,
  Hover (browser), Send Hotkey and Keyboard Shortcuts, and on the desktop Get Text as a `read`. Their selectors become locators.
- On the desktop, Extract Table Data (and the classic Extract Structured Data) on one table, grid or list becomes a
  `readTable` step on that element, its rows returned under the name of UiPath's output variable (else `table`). It
  reads every column and at most 5000 rows: UiPath's own column selection and row limit are not imported, and the
  report says so on the step. An extraction that pages (a next page link or Max Pages), or whose target is not one
  table, grid or list (or finds it by position, a wildcard or a variable), is not imported and is reported: a partial
  or wrong read that looks complete would be worse. The step
  needs the Windows package 0.3.0 or later ([`readTable`](../reference/steps.md)).
- Open Application, Use Application and Attach Window give the app the desktop steps start.
- A file typed into a Save dialog becomes the run's export folder and an `expectFile` step that returns the file.
- Credentials and Type Secure Text become the Site Login's sign-in (browser) or a secret variable (desktop).
- A variable that desktop steps type or choose starts, in the generated workflow, with the value the project gives it:
  its argument's default, or what the invoking workflow passes in (a plain value, or a variable's default). Change it
  on **Run steps**. A secret variable never gets one, whatever the letter case, nor a name that reads like a password,
  PIN, secret or token, nor a value of the RPA Site Login or one the import removed as a secret. A value set by an expression is left empty.
- Around the steps, in the generated workflow: If, For Each, Switch, Read Range and Write Range, HTTP Request, Send
  Outlook or SMTP mail, Delay and Invoke Workflow File become n8n nodes, with notes for what to fill in.
- Retry Scope, Try Catch, Check App State, Element Exists, While, Flowchart and State Machine: the UI activities inside
  are imported in order, and the report says what the block did that the steps do not (a retry, a loop, a decision).
- Orchestrator queue activities become the RPA node's work queue operations on RPA Control
  ([Work queues](../reference/operations.md#work-queues)), wired in the flow with the **RPA Control** credential to
  pick. Values UiPath set with an expression go in the node's notes, to set by hand. The mapping follows the activity
  names and properties as they appear in exported XAML: an activity without the property that decides what its node
  does (the queue, the status, the time to defer to), or with a value UiPath does not offer, is reported as not
  imported rather than guessed, and any other property it carries is reported as not imported.

  | UiPath activity | In the generated workflow |
  | --- | --- |
  | Add Queue Item | **Add Queue Items**: the queue, the reference (an item whose reference the queue holds already is skipped, never added twice), the priority (High 100, Normal 50, Low 0) and Defer Date as **Defer Until**. The item information's names become the payload; a value only where UiPath gave a plain one, never under a name that reads like a password or a secret, and never a value of the Site Login or one the bot types into a password field. The due date is dropped and reported: an RPA Control item has none. |
  | Bulk Add Queue Items | **Add Queue Items**, one queue item per input item: give it one item per row. |
  | Get Transaction Item | **Get Next Queue Item**: claims one item with its lock token. A workflow usually starts with the **RPA Queue Trigger** instead, one execution per item. |
  | Set Transaction Status | **Complete Queue Item**: Successful is **Done**, Failed with a business exception **Business Failure**, Failed with an application exception (UiPath's default) **System Failure**. A status or kind set by an expression, or no kind beside a property the import does not know, becomes a **System Failure** with **A Write May Have Gone Out** on: the item goes to review, never runs twice, until you set the outcome. |
  | Postpone Transaction Item | **Defer Queue Item**: gives the claimed item back until **Defer Until**, without counting the attempt. Do not complete the item after it. The due date is dropped and reported. |
  | Set Transaction Progress | Dropped: RPA Control keeps no progress text. |
  | Add Transaction Item | Not translated: it adds and starts an item in one call. Add it, then claim it. |
  | Get Queue Items | Not translated: a workflow does not list a queue's items. See them in RPA Control. |
  | Delete Queue Items | Not translated: only an RPA Control admin deletes items. |
  | Wait Queue Item | Not translated: start the workflow with the **RPA Queue Trigger**. |

  A Set Transaction Status in a Catch branch is not imported, like the rest of the branch, so a failed run stops without
  completing its item, which goes to review when its lock runs out. To send failures back, connect **Run steps**'
  error output to a **Complete Queue Item** set to **System Failure**. The `queue-work-items` pattern shows the whole
  shape ([Workflow patterns](../../AGENTS.md#workflow-patterns)).

**What is left out, and reported:** the browser's Get Text, Extract Data and Extract Table Data (write an `extract` or
`extractTable` step), Orchestrator
assets, Catch branches, wildcard and fuzzy selectors, image and computer-vision targets, Java apps, Citrix
and Remote Desktop windows, and SAP GUI for Windows. A UiPath project gives one step list per sequence, named
`<name>-1`, `<name>-2`. In the workflow it hands over, each RPA node has the name of its step list.

## From a website recording or Playwright code

- **Chrome Recorder**: in Chrome DevTools, open the **Recorder** panel, record the task once, then **Export → JSON**.
  Hovers and scrolls are dropped.
- **Playwright code**: run the Playwright recorder, `npx playwright codegen https://example.com`, and save the
  JavaScript or TypeScript it writes. Python, Java and C# are refused:
  `Only JavaScript or TypeScript Playwright code can be imported; record with --target javascript.`

Clicks, typing, choices, checks and Enter come over, and from Playwright code also hovers, clicks with Ctrl, Shift
or Alt held, and key presses. A file upload and page JavaScript have no step and are reported. Steps that read no rows,
download no file and take no screenshot cannot be proved by a replay:
`These steps read no rows, download no file and take no screenshot, so there is nothing to prove: the draft is returned for review but cannot be signed.`
Steps that download several files, or take a screenshot, are proved together: every download step that runs must bring
its file, and each download needs a `check` that names the file or its columns. The review page lists each file with its
name and size, and each screenshot. When steps cannot be proved for another reason, the message says what they do and
what stands in the way, such as a download without a check.

## From a recording of a Windows app

Record the work with the RPA Recorder and upload the `.rpa-recording.json` file: [Record a bot](record-a-bot.md).
A recording gives no table step: to return every row of a grid or list, add a `readTable` step in the step editor or
the step document.

## From steps you wrote

Write the steps as JSON ([Steps](../reference/steps.md)), save them as a `.json` file, and upload it with the source
**Step document**. This is how hand-written or hand-fixed steps get approved and signed. Steps that submit a form,
download through a form, type a secret or change a password are not run by the import: they go to approval as
written, marked so.

Steps that use a run variable (`{{var.name}}`) need a value for the replay: before you upload, open the import form's
workflow and add each one, with a value to try, in **Import steps → Options → Variables**. Without it, the replay
stops with `missing input "name"` and says where the value goes. A secret one is not replayed, as above.

Steps that read rows need an `idPattern` on each `extract` and `extractTable` step ([ID Pattern](../reference/steps.md#id-pattern)).
The import checks the rows it reads with it, and the workflow file's **Run steps** gets the same **ID Pattern**. The
form asks for nothing more. Without one, the last page says:
`These steps read rows, but a step that reads them has no idPattern, so the replay cannot check the rows: the draft is returned for review but cannot be signed. Give each extract and extractTable step an idPattern, the shape of the ID every row has, such as INV-\d{4}.`

## Change an approved bot, or sign it again

1. Open the **Import a bot** form. Leave **Bot file** empty and type the bot's name in **Name for the steps**. If its
   approved version does not fit this form, a page asks first whether it was approved on another import form; change
   it there (its workflow's note names that form), or answer that the signing key or the row changed to go on.
2. The next page shows the steps that run now under that name, to read or copy. Under **What to do**, choose
   **Change values** and click **Review**.
3. The values page has one field for each value the steps type, choose or open, in step order, with the approved
   value in it, such as `6. Type into To: typed value` holding `2026-09-30`. A browser step's control has a field
   for its name too, such as `3. Click: control name` holding `Line Item Report`: change it when the site renamed
   a button, link or field. Change the ones you need and click **Review**.
4. The review page of an import follows: read every step, check the write ticks of desktop steps, and choose
   **Approve and sign** or **Reject**.

Everything else, such as adding or removing a step, a control found by a selector, a test id or its position, or a
desktop control, is changed as JSON: choose
**Change the steps as JSON**, open the steps in the step editor (the link at the end of the page; it checks each change
as you make it and never sends the steps anywhere) or copy them into an editor of your own, change what you need, and
paste the whole step document into the box. To sign the steps again as they are, for example after the signing key changed, choose **Sign the
approved steps again, unchanged** and leave the box empty.

On the values page, only the values and names you change change. Where a step's own description quotes the old value
or name, it gets the new one too; where it does not, it is left as it is, and the review page shows it in red when it states another
value. A value is taken as text. A value with `{{` is refused, because steps read `{{` as the start of a variable, and
nothing is imported. Change no value and click **Review**: the steps are signed again, and the review page says that
no value was changed. The page has no field for a value a field cannot hold as it is (with `<`, `>`, a line break, or
a space at an end) or for several options: it shows them, and they are changed as JSON. A run variable
(`{{var.name}}`, such as a value you ticked in the recorder) is not changed on the form at all: the page says so, and
you change it on the bot's workflow, in the RPA node's **Options → Variables**, with no new approval. A control's name cannot be empty; its role and exact match stay as they are. For a bot with more than 80 values and
control names, or none, **Change values** is not offered.

Signed again unchanged, the steps are the active row's steps as the workflow reads them from the Data Table: they do
not pass through your browser, also when you pasted them back unchanged under sign again. A choice that does not fit the
box (sign again or change values with other steps in the box, or change as JSON with an empty box) brings the page
back with what to correct at its top, your choice and the pasted steps kept; nothing is imported or signed until it
fits. Pasted text is taken as you typed it. A line near the top of the review page, in bold, says
whether the steps differ from the approved version, and which steps were removed, added or moved and which steps or settings changed, with each changed value as old →
new (`step 4: description "Type into To: "2026-09-15"" → "Type into To: "2026-09-30"", typed value "2026-09-15" →
"2026-09-30"`). Text that is not a step document ends on a page that says so, and nothing changes. On desktop steps,
a step that changed starts its write tick from the rule, and the review page says so when that differs from its
approved tick.

Approved, the steps become the next version under that name (version 2 replaces version 1), signed with the current
key, and the old row is superseded: the bot's workflow runs the new version as it is. The last page, titled by what
happened, says `Signed again: <name> version 2, unchanged.`, or `Changed: <name> version 2 is now the version that
runs, replacing version 1.` Desktop steps signed again with other write ticks say which: `Signed again: <name> version
2, steps unchanged; write marks changed from version 1: added step 9 (Click Post).` (marks are compared only with an
approved version whose signature fits this form; otherwise it says `steps unchanged` and lists the marks signed). Rejected, or not answered within 10 minutes, the old version keeps running, and the last page says `Nothing
changed: <name> version 1 keeps running.` This path offers no workflow file. A name the form does not find ends on a page that lists the approved
bots.

## From Power Automate Desktop

There is no importer. Rebuild the flow in n8n: record each UI part with a recorder, and use n8n nodes for the rest.

| Power Automate Desktop | Here |
|---|---|
| UI automation (click, populate text field, select, check) | Record it with the RPA Recorder: desktop steps |
| Browser automation | Record it with Chrome's Recorder or Playwright and import it, or use the node's quick operations (Screenshot, Get Page, Extract Data, Fill and Submit Form, Download File) |
| Extract data from web page | Extract Data, or an `extract` step |
| Get details of a UI element (desktop) | F9 in the recorder: a `read` step |
| Send keys | Recorded keys: `key` (desktop) or `press` (browser) |
| Variables, Text, Date time | n8n's Edit Fields (Set) and Date & Time nodes, and expressions. Values reach steps as `{{var.name}}` |
| Conditionals (If, Switch) | n8n's If and Switch nodes. Inside browser steps, `when` |
| Loops (Loop, For each) | n8n's Loop Over Items, or one run per item. No loop inside desktop steps |
| Wait | n8n's Wait node, or a `waitFor` step |
| Run subflow | n8n's Execute Workflow node |
| On block error | The node's error output, **Retry On Fail**, and n8n's Error Workflow |
| Excel | n8n's Extract from File and Convert to File for files, Microsoft Excel 365 for files in Microsoft 365. Driving the Excel app itself was not tested |
| Email, Outlook | n8n's Send Email, Email Trigger (IMAP), Microsoft Outlook and Gmail nodes |
| HTTP, web services | n8n's HTTP Request node |
| Database | n8n's database nodes, such as Postgres, MySQL and Microsoft SQL |
| File, Folder, Compression | n8n's Read/Write Files from Disk and Compression nodes, on the n8n machine. A desktop run returns files its app saved (`expectFile`). Nothing puts a file on the Windows machine. To a file share or SharePoint: [Send the files a run returns](#send-the-files-a-run-returns) |
| Clipboard | Read only: a desktop `read` with `clipboard` right after a Copy click |
| Scripting (PowerShell, Python, VBScript, JavaScript) | n8n's Code node (JavaScript or Python), which runs in n8n. Nothing runs a script on the Windows machine |
| Run application | A desktop run starts its one allowed app and closes it at the end |
| Display message, input dialog | An n8n form, or an email that waits for an answer |
| Credentials | RPA Site Login (browser sign-ins) and RPA Secret Variables (desktop secrets) |
| Mouse at a position, image-based clicks, OCR | No equivalent |
| Terminal emulation, Citrix, SAP GUI for Windows | No equivalent |
| Triggers and schedules | n8n's Schedule Trigger, Webhook, Form Trigger and Email Trigger |

## Send the files a run returns

A run returns each file it downloaded as a binary, `file_<n>`, and lists them in `files` with `fileName` and
`binaryProperty`. A run that failed after some downloads keeps those files on its error item, listed in
`details.files`. Upload nodes take one file per item, so split them first with a **Code** node after the RPA node:

```js
return $input.all().flatMap((item) => (item.json.files ?? item.json.details?.files ?? []).map((f) => ({
  json: { fileName: f.fileName, binaryProperty: f.binaryProperty, account: item.json.account ?? item.json.details?.account ?? null },
  binary: { data: item.binary[f.binaryProperty] },
})));
```

Each item then holds one file in `data`, its name in `fileName`, and the binary it came from (`file_13`) in
`binaryProperty`. Two steps may download files of the same name, such as `Enquiries.xlsx` twice: put
`binaryProperty` in the name you give each file, or the second overwrites the first. The day as text for a folder or a
file name: `{{ $now.toFormat('yyyy-MM-dd') }}`. These nodes are in n8n 2.45:

- **SharePoint**: the **Microsoft SharePoint** node, **File → Upload**: pick the **Site** and the **Parent Folder**,
  set **File Name** to `{{ $json.fileName }}` and **Input Binary Field** to `data`. It does not make folders, and the
  file name cannot hold a folder path. For a dated archive, put the day in the file name, such as
  `{{ $now.toFormat('yyyy-MM-dd') }}_{{ $json.binaryProperty }}_{{ $json.fileName }}`, or make the day's folders ahead.
- **A file share reached over SFTP** (a file server with an SFTP service, such as Windows' OpenSSH server): the
  **FTP** node with **Protocol** SFTP, **Upload**, **Path** `/Reports/{{ $now.toFormat('yyyy-MM-dd') }}/{{ $json.fileName }}`,
  **Binary File** on, **Input Binary Field** `data`. It makes the missing folders of the path itself.
- **A Windows (SMB) share**: n8n has no SMB node. Mount the share on the machine n8n runs on (in Docker, a volume of
  the share), and use **Read/Write Files from Disk → Write File to Disk** with a path under that mount. It does not
  make folders and fails with `The file or directory does not exist`: put the day in the file name, or make the
  folders ahead. n8n 2 turns off its Execute Command node by default, so a workflow cannot make one with a command.
  The path must be inside the folders n8n may write to (`N8N_RESTRICT_FILE_ACCESS_TO`). In the compose stack that is
  `/home/node/.n8n-files`, the [exports folder](browser-bot.md#the-exports-folder): mount the share there, or below it.
- **Azure**: the **Azure Storage** node has blobs and containers, not Azure Files. **Blob → Create** with **Blob
  Name** `{{ $now.toFormat('yyyy-MM-dd') }}/{{ $json.fileName }}` and **From** Binary, field `data`: a name with `/`
  shows as a folder, with nothing to make first. An Azure file share is an SMB share: mount it as above.

On the error output too: in the workflow the import form hands over, that output ends at **Stop and Error**, which
ends the execution, and n8n runs the branches of an output from the top down. So place the Code node and its upload
above **Log failed run** on the canvas.

## From toema/n8n-playwright

`toema/n8n-playwright` runs verbs in one browser that later nodes reuse. Here each item runs in a fresh browser, so put
a whole job in one operation.

| In toema/n8n-playwright | Here |
|---|---|
| Navigate | The **URL** of any operation, or a `goto` step |
| Screenshot | **Screenshot** |
| Get Text | **Get Page**, or **Extract Data** for a table or list |
| Click, Fill | **Fill and Submit Form** for one form, **Run Steps** for more |
| Custom Script | **Run Steps**. There is no JavaScript step: JavaScript cannot be signed or held to the allowed sites. A step list can be signed, repaired and approved |

Sites are allowed one by one (add more under **Also Allow These Sites**), private addresses need **Allow Private
Network**, and sign-ins use an **RPA Site Login**, not a typed password.
