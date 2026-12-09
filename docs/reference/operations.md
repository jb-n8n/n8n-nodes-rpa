# Operations reference

The **RPA** node has seventeen operations. The six quick ones take a URL and one or two fields, open a public page and
need no login. Three advanced ones run, sign and import step lists, **List Machines** reads the Windows machines of RPA
Control, and seven work with the [work queues](#work-queues) of RPA Queue, beside a trigger node of their own, the
[RPA Queue Trigger](#rpa-queue-trigger).

| Operation | What it does | Credentials |
|---|---|---|
| **Screenshot** | Take a screenshot of a page | RPA Browser |
| **Get Page** | Get the text, HTML or title of a page | RPA Browser |
| **Save as PDF** | Save a page as PDF | RPA Browser |
| **Extract Data** | Extract a table or list from a page | RPA Browser |
| **Fill and Submit Form** | Fill in and submit a form | RPA Browser |
| **Download File** | Download a file from a page | RPA Browser |
| **Run Steps** | Run a list of browser or desktop steps | RPA Browser, RPA Desktop Runner or RPA Control, and optionally RPA Site Login, RPA Step Verification, RPA Step Signing, RPA Secret Variables, RPA Redis, RPA Queue |
| **Sign Steps** | Sign a repaired step list | RPA Step Signing, and the RPA Site Login the steps use. With **Check Only**, RPA Step Verification when it has one: it then checks with the keys a run checks with |
| **Import Steps** | Import steps from a recording, code or a UiPath bot | RPA Browser when browser steps are replayed, RPA Site Login when the bot signs in. RPA Step Verification, RPA Desktop Runner and RPA Control are never read: they are only passed on to the workflow file |
| **List Machines** | List the Windows machines of RPA Control | RPA Control |
| **Add Queue Items** | Add items to a work queue | RPA Queue |
| **Get Next Queue Item** | Claim the next items of a work queue | RPA Queue |
| **Complete Queue Item** | Complete a claimed queue item | RPA Queue |
| **Get Queue Item** | Get a queue item as it is now | RPA Queue |
| **Extend Queue Item Lock** | Extend the lock of a claimed queue item | RPA Queue |
| **Defer Queue Item** | Give a claimed queue item back until a later time | RPA Queue |
| **List Review Items** | List the work queue items waiting for a person | RPA Queue |

Each input item is one run in a fresh browser context. Nothing (cookies, storage, the open page) carries over between
items, nodes or executions. Failures and their codes are in [Errors](errors.md).

**Runs On** starts at **A browser**, **RPA Redis** shows only with **Share Login Breaker Across Workers (RPA Redis)**
on, and **Signature** and **Approved By** are on the node's **Settings** tab. The work queue operations and List Review
Items use the RPA Queue credential.

## What every quick operation has

- **URL** (required): `http` or `https`. Only this site is visited. Add others under **Options → Also Allow These
  Sites**. A URL that still contains `{{` after n8n resolved its expressions is refused: `URL must not contain {{ }} templates`.
- **Options**:

| Option | Default | What it does |
|---|---|---|
| **Wait Until** | Load | Load, DOM Content Loaded or Network Idle. Network Idle can hang on pages that keep polling. |
| **Wait for Element** | none | An element waited for before acting. |
| **Timeout (Seconds)** | 30 | Per step. |
| **Max Seconds** | 180 | The whole run, at most 600. It starts once the run has a browser session. |
| **Wait for a Free Browser Session (Seconds)** | 300 | How long the run waits when every session of the browser service is in use, 0 to 600. 0 means one try and no waiting. The wait does not count against **Max Seconds**. If no session is free by then, nothing runs and the item fails `busy` with `(no_free_session)`. Cancelling the execution stops the wait at once. A browser service that scales counts the runs waiting and starts new replicas meanwhile. On Amazon ECS that takes several minutes, so set 600 for runs that should wait for it ([Amazon ECS](../deploy/aws-ecs.md)). Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection. |
| **Viewport** | 1280 x 800 | Width 320 to 3840, height 240 to 2160. |
| **Also Allow These Sites** | empty | Other hosts the page may open or load files from, separated by commas. No wildcards. |
| **Allow Private Network** | off | Allow addresses on your own network for the allowed sites. Set it directly: an expression is refused. |
| **Debug Trace** | On Failure | Attach a scrubbed browser trace as binary `trace`: On Failure, Always or Never. A trace larger than 32 MiB is not kept: a failure's `details.traceNote` says so. |
| **Max Items** | 100 | More input items than this fail before any run starts. |

- **Output**: `{ url, title, status, ...operation fields, steps, blockedRequests }`. Extract Data differs, see
  [Extract Data](#extract-data). `status` is the page's HTTP status.
  A 401, 403 or 429 succeeds and reports its `status`. A 404 or 410 fails `not_found`, a server error `site_down`.
  `steps` is the step list the operation ran, ready to paste into Run Steps. `blockedRequests` lists writes that were
  blocked, and is there only when one was.
- **Binary files**: Screenshot and Save as PDF put their file in the field named by **Options → Put Output in Field**,
  and name the file after it: `screenshot.png`, `pdf.pdf`. The field cannot be `trace`:
  `Put Output in Field must not be "trace": the debug trace uses that field.`

### Screenshot

**Capture**: Full Page (default), Viewport or One Element (then an **Element** locator, see
[Locators](steps.md#locators)). Output: a PNG in binary `screenshot` (`screenshot.png`).

### Get Page

**Return**: Text (default), HTML, or Title and URL Only. Output: `text` or `html`, and `truncated: true` when the page
was larger than 5 MiB.

### Save as PDF

**Paper**: A4 (default) or Letter. Options: **Print Background**. Output: a PDF in binary `pdf` (`pdf.pdf`). It needs
a headless browser: with a browser that shows a window, it fails `incomplete` with `Save as PDF needs headless Chromium`.

### Extract Data

**Shape**: Table or List of Items.
- **Table**: a **Table** locator that matches exactly one table. Headers come from `thead th`, else the first row.
- **List of Items**: an **Item** locator that matches every item, and **Fields** (name, locator, **Attribute**: Text,
  Link (Href), Source (Src), Title, Alt Text or ARIA Label). Without Fields, each row is the item's text in `text`.

Options: **Output** (One Item per Row, or All Rows in One Item), **Next Page** and **Max Pages** (10), **ID Pattern
(Regex)** ([ID Pattern](steps.md#id-pattern)), **Stated Total Pattern (Regex)**, **Required Fields**, **Text That Means
No Results (Regex)**. Zero rows is `incomplete`, unless Text That Means No Results matches the page.

Output: with One Item per Row (the default), each row's fields and `_meta: { url, title, status, rowCount, confirmed,
row }`; the first row's `_meta` also has `steps` and `blockedRequests`, and zero rows give one item with
`_meta.rowCount: 0`. With All Rows in One Item: `{ url, title, status, rows, rowCount, confirmed, steps,
blockedRequests }`.

**Stated Total Pattern** is the only count check, and it runs only when you set it: a regular expression whose first
group is the total the page states. When it matches and the row count differs, the run fails `incomplete`. `confirmed`
is `true` only when a Stated Total Pattern is set and the page's total matched the row count. Otherwise `confirmed` is
`false` and the rows still come through.

### Fill and Submit Form

**Fields** (a locator and a value each) and **Submit Button**. Output: `text` (the page after the submit), `submitted`
and `writes` (method, host, path of every request sent).
- **Text fields only.** For selects and checkboxes, use Run Steps (`select`, `check`). A password field is refused:
  `Fill and Submit Form cannot fill password fields. For sites behind a login, use Run Steps with a Site Login.`
- Writes are allowed only during the submit click: at most 3 POST requests, each to the URL's site or an allowed site.
- **Check `submitted`.** A click that sent no POST is still a success, with `submitted: false` and `writes: []`.
- **Typed values can show up in outputs.** The trace keeps the values typed into the fields, and the page text after
  the submit may echo what you sent. Set **Options → Debug Trace** to Never for sensitive form data.
- A submit is not idempotent. **Retry On Fail** or a re-run sends it again.
- Its `steps` output does not run unchanged in Run Steps: the values are `{{var.f0}}`, `{{var.f1}}` placeholders that
  need **Options → Variables**, and Run Steps has no write window for the click. Replace the click with a `submit`
  step that declares the form's host, path and method.

### Download File

**Download Link or Button** (a locator). Clicking it must start a GET download. Options: **Allowed File Types** (CSV,
Plain Text, PDF and XLSX by default, also JSON, ZIP, PNG, JPEG and DOCX, checked by the file's contents), **Max File
Size** (MB, 50, at most 200). Output: `fileName`, `mimeType`, `bytes` and the file in binary `file`. The output's
`status` is `null`, because the last thing the page loaded is the file itself. A download that needs a POST is a Run
Steps job with a declared `submit`.

## Run Steps

Runs a list of browser or desktop steps. [Steps](steps.md) lists every step.

| Field | What it is |
|---|---|
| **Runs On** | Which credentials the node asks for: **Browser and desktop apps** (every slot), **A browser** (the default) or **A Windows desktop app**. It does not decide where the steps run. The steps do. See [Runs On](#runs-on). |
| **Desktop Connection**, **Machine or Pool**, **Wait for a Free Machine (Seconds)** | How desktop steps reach a Windows machine: directly, or through RPA Control. See [Through RPA Control](#through-rpa-control). Hidden when Runs On is **A browser**. |
| **One Session for All Items** | Desktop steps, off by default, typed in: every input item runs in one session on one machine, with one sign-in and one start of the app, and the steps once per item with that item's **Options → Variables**. Everything else must be the same for every item. The session stops at the first failed item; the items after it fail `not_started` ([One Session for All Items](../guides/desktop-bot.md#one-session-for-all-items)). Hidden when Runs On is **A browser**. |
| **Steps From** | Typed in. **This Node's Input** (the default, and what a node saved before this field does): Steps, Signature and Approved By are set on the node, usually mapped from the node before it. **An Approved Bot**: the node gets the bot's newest approved version itself. See [Steps from an approved bot](#steps-from-an-approved-bot). |
| **Bot Name**, **Approved Steps Workflow** | With **An Approved Bot** only, both typed in: the name the bot was approved under, and the workflow **RPA: Approved steps**. |
| **Steps (JSON)** | A step document or a bare array of steps. Usually mapped from a Data Table row: `{{ $json.steps }}`. Empty means a first run, which needs AI Repair. Hidden with **An Approved Bot**. |
| **Start URL** | Browser steps only. Required without a Site Login, and it sets the allowed site. With a Site Login it must be on the credential's sites. Hidden when Runs On is **A Windows desktop app**. |
| **Require Signed Steps** | On by default. **Signature** and **Approved By** must be present and verify, or the run fails `script_untrusted` before anything opens. Turn it off only for steps you typed here. Hidden with **An Approved Bot**, which always requires signed steps. |
| **Signature**, **Approved By** | From the signed row, mapped from the same item as the steps. They are on the node's **Settings** tab. Hidden with **An Approved Bot**. |
| **AI Repair** | Off by default. On adds **Goal**, a **Model** input and a second output, **Repaired Steps** ([AI Repair](steps.md#ai-repair)). |
| **Expected File (First Version)** | With AI Repair, browser steps only: the checks for a download that AI builds for the first time. Hidden when Runs On is **A Windows desktop app**. |
| **Keep Queue Item Locked**, **Item ID**, **Lock Token** | Off by default, typed in. On, Run Steps keeps the claimed work queue item locked while it waits and runs: it sets the lock to 2 minutes as it starts, renews it every 40 seconds and once more when it ends. **Item ID** and **Lock Token** are the item's, from the RPA Queue Trigger by default, as on Complete Queue Item. It shows the **RPA Queue** slot. When RPA Queue answers a renewal `lock_lost`, the run stops at once and the item fails `lock_lost`, which never says nothing was written. Any other failed renewal does not stop the run. It does not work with **One Session for All Items** ([Run Steps keeps the item locked](../guides/long-work.md#long-items-extend-and-defer)). |
| **Share Login Breaker Across Workers (RPA Redis)** | Off by default. On shows the **RPA Redis** slot: the login breaker, the run lock and the record of a failed repair are kept in Redis, so every n8n worker shares them. Turn it on in queue mode with a Site Login or AI Repair ([n8n operator reference](operator.md#queue-mode)). Off, the node runs as without RPA Redis. Hidden with **A Windows desktop app**. |
| **Options** | **Name**, **Expected Version**, **Variables**, **ID Pattern (Regex)**, **Stated Total Pattern (Regex)**, **Required Fields**, **Text That Means No Results (Regex)**, **Allow Unsigned Writes**, **Deliver Unconfirmed Rows**, **Max Agent Actions** (40), **Max LLM Tokens** (200,000), **Show the Model Screenshots** (desktop steps, off by default: [AI data](ai-data.md)), **AI Repair Reset Key** (a new value lets a repair that failed try again: [A failed repair does not try again](errors.md#a-failed-repair-does-not-try-again)), **One-Time Code Workflow**, **Code Timeout (Seconds)** (120), **Login Breaker Reset Key**, and the quick operations' Timeout, Max Seconds, Wait for a Free Browser Session (browser steps only), Viewport, Also Allow These Sites, Allow Private Network, Debug Trace and Max Items. **An Approved Bot** hides Name, Expected Version and Allow Unsigned Writes. When Runs On is **A Windows desktop app**, the options shown are Name, Expected Version, Variables, Allow Unsigned Writes, Timeout, Max Seconds and Max Items, and with AI Repair also Max Agent Actions, Max LLM Tokens, Show the Model Screenshots and AI Repair Reset Key ([Runs On](#runs-on)). |

Credentials: **RPA Browser** for browser steps, **RPA Desktop Runner** for desktop steps (**RPA Control** instead when
**Desktop Connection** is **Through RPA Control**), **RPA Site Login** (optional,
with it every allowed site comes from the credential), **RPA Step Verification** (when Require Signed Steps is on or a
Signature is set: its public keys check approvals), **RPA Step Signing** (never read by Run Steps, and its slot is
hidden with **An Approved Bot**: when one is attached, a run of signed steps shows a hint to take it off the node), **RPA Secret Variables** (optional: its Variables, and May Be Typed Into to limit the apps and
sites its values go to, see [Security](security.md#secret-variables)), and
**RPA Redis** (optional, needed in queue mode with a Site Login). Its slot shows once **Share Login
Breaker Across Workers (RPA Redis)** is on. **RPA Queue** only with **Keep Queue Item Locked** on, and then it is
needed: without it every item fails as a configuration error before anything runs.

The error output is output 1, or output 2 when AI Repair is on.

The Data item's `confirmed` says whether the rows were counted against a total: `true` when the page states one
(**Options → Stated Total Pattern (Regex)**) and it matched the rows read, or after an AI repair whose proof passed.
`false` is not a failure: a run that reads no rows, downloads a file, runs desktop steps, or reads rows with no total
to check them against says `false` and succeeds. A count that does not match fails the run (`incomplete`).

### Steps from an approved bot

With **Steps From** set to **An Approved Bot**, Run Steps needs no node before it to get the steps. Once per run of
the node, whatever the number of items, it calls the workflow picked in **Approved Steps Workflow** with the
**Bot Name** and `want` `active`, as an Execute Workflow node does: that workflow's **This workflow can be called by**
must let this workflow in, and it must be published. It takes the steps, the signature, the approver and the version
from the row it answers and checks them as it checks mapped steps: the steps must carry the bot's name, the row's
version and a valid approval. Signed steps are always required, and unsigned writes never allowed.

- No approved version yet: with AI Repair on, the run is a first run, as with empty Steps. With AI Repair off, it is a
  configuration error that says to approve a version on the import form or to check **Bot Name**.
- An answer that is not one row of this bot, or a workflow that cannot be run, is a configuration error that says
  what is wrong, and nothing runs ([Errors](errors.md#messages)).
- The node has no **RPA Step Signing** slot in this mode, and never reads one, also when a stored node still holds
  one: the workflow that runs a bot holds no key that approves steps. The approval is checked with RPA Step
  Verification.

Desktop steps, **Through RPA Control** and **One Session for All Items** work the same way: every item runs the one
approved version the workflow answered. What Run Steps outputs does not change.

Every workflow this package ships runs its bots this way. A workflow with an Execute Workflow node that gets the row,
and Steps, Signature and Approved By mapped from it, runs too.

### Runs On

Run Steps and Import Steps have **Runs On**. It only chooses which credential slots and fields the node shows: on Run
Steps, **A Windows desktop app** also hides **Start URL**, **Expected File (First Version)** and **Share Login Breaker
Across Workers**, which a desktop run never reads, and **A browser** hides the desktop fields (**Desktop Connection**,
**One Session for All Items**, **Show the Model Screenshots**).

**A Windows desktop app** also hides the options that do nothing there. On Run Steps: Viewport, Also Allow These
Sites, Allow Private Network, One-Time Code Workflow, Code Timeout, Login Breaker Reset Key, Debug Trace, the row checks
(ID Pattern, Stated Total Pattern, Required Fields, Text That Means No Results) and Deliver Unconfirmed Rows. On Import
Steps: Viewport, Login Breaker Reset Key and Debug Trace. Import Steps still shows Also Allow These Sites, Allow Private
Network, One-Time Code Workflow and Code Timeout, because a desktop import writes them into the browser **Run steps** of
its workflow file. n8n leaves out the value of a hidden option, also when the node
runs: a desktop node saved with a row check or with Deliver Unconfirmed Rows runs without it. With **Browser and
desktop apps** every option shows, and desktop steps refuse a row check and Deliver Unconfirmed Rows.

The steps themselves decide where they run: desktop steps run on the desktop runner and browser steps in a browser,
whatever Runs On says. Type it. An expression shows every slot.

| Runs On | Run Steps shows | Import Steps shows |
|---|---|---|
| **Browser and desktop apps** | RPA Browser, RPA Site Login, RPA Step Verification, RPA Step Signing, RPA Redis, RPA Desktop Runner (Desktop Connection **Direct**) or RPA Control (**Through RPA Control**), RPA Secret Variables | RPA Browser, RPA Site Login, RPA Redis, and the three slots only passed on: RPA Step Verification, RPA Desktop Runner, RPA Control |
| **A browser** (the default) | RPA Browser, RPA Site Login, RPA Step Verification, RPA Step Signing, RPA Redis, RPA Secret Variables | RPA Browser, RPA Site Login, RPA Redis, RPA Step Verification (only passed on) |
| **A Windows desktop app** | RPA Step Verification, RPA Step Signing, RPA Desktop Runner (Desktop Connection **Direct**) or RPA Control (**Through RPA Control**), RPA Secret Variables | RPA Step Verification, RPA Desktop Runner and RPA Control (only passed on) |

RPA Redis shows only with **Share Login Breaker Across Workers (RPA Redis)** on, so a new Run Steps
node shows five slots: RPA Browser, RPA Site Login, RPA Step Verification, RPA Step Signing and RPA Secret Variables.

n8n removes a credential whose
slot is hidden, so choosing **A browser** or **A Windows desktop app** removes the other kind's credentials from the
node. When steps need a credential whose slot Runs On hides, the run fails with the usual message and one more
sentence, for example `Its slot shows when Runs On is A Windows desktop app or Browser and desktop apps.` The workflow
an import makes sets Runs On on each **Run steps**: **A browser** for browser steps, **A Windows desktop app** for
desktop steps. Its RPA nodes are version 2.1. Sign Steps and the quick operations have no Runs On.

### Through RPA Control

Desktop steps reach a Windows machine directly, or through RPA Control: the machines dial out to RPA Control, and n8n
asks it for a free machine ([Desktop bots through RPA Control](../install/rpa-control.md)). These fields are typed in
(an expression is refused), except the wait. Browser steps do not use them.

| Field | What it is |
|---|---|
| **Desktop Connection** | **Direct** (the default): n8n connects to the desktop runner of one machine, with the **RPA Desktop Runner** credential. **Through RPA Control**: n8n asks RPA Control for a machine, with the **RPA Control** credential. A node saved before this field existed is Direct. |
| **Machine or Pool** | Through RPA Control. **A Pool** (the default): any free machine of the pool in **Pool Name**. **One Machine**: the machine in **Machine Name**, and the run waits for it only. The names are RPA Control's, as `control machines` lists them. |
| **Wait for a Free Machine (Seconds)** | Through RPA Control: how long the run waits when every machine it may use is busy, 300 by default, at most 3,600. If none is free by then, nothing runs and the item fails `busy` with `(no_free_machine)`. An RPA Control that does not answer is tried again within the wait. The wait and the run together last at most 600 seconds, whatever the field says: the steps get **Options → Max Seconds** after the wait, or what is left of the 600 seconds when that is less. Work that arrives in bursts, or more work than the bots can take at once, belongs in a work queue: a waiting run holds an n8n execution and the caller's connection. |

The **RPA Control** credential:

- **RPA Control URL**: RPA Control's one `https://` address, with `:port` only when the port is not 443, such as
  `https://rpa.example.com`. The Windows machines' `-ControlUrl` is the same address.
- **Client Key**: the line `control key create` prints, `rpa_ck_…@rpa.example.com`: the key and the address it belongs
  to. The key is sent to that address only: a key that belongs to another address than the URL is refused before
  anything is sent. Whoever may use the credential reaches every pool the key reaches: give each team a key of its own.
- **CA Certificate**: for a certificate from your own certificate authority, that authority's certificate (PEM). Then
  n8n trusts only that authority for RPA Control. Empty when n8n trusts the certificate already.

n8n tests the credential when you save it: RPA Control answers, and accepts the key. Nothing waits for a machine.
When an [instance policy](instance-policy.md#the-keys) has `services.control`, that list must hold the URL. A run
through RPA Control adds `machine` (the machine that ran it) and `channel` to its Data item; its errors are in
[Errors](errors.md#through-rpa-control).

### Moving from a direct runner

A workflow saved before RPA Control reaches its machine with the **RPA Desktop Runner** credential (**Desktop
Connection** **Direct**). Direct keeps working: move a workflow when its machine is enrolled in RPA Control.

1. Enroll the machine ([install](../install/rpa-control.md#8-install-the-windows-machine)) and make a client key for its
   pool and the **RPA Control** credential ([steps 6 and 7](../install/rpa-control.md#6-make-a-client-key-for-n8n)).
   A machine installed directly does not switch in place: remove RPA with `Uninstall-Rpa.ps1` and install it again
   with `-ControlUrl` and an enrollment token, under the same computer name.
2. Put an n8n API key in `N8N_API_KEY` (as the owner or an admin) and list what would change. The command only reads
   until you add `--apply`. `--machine` names, once for each RPA Desktop Runner credential, the machine it is:

   ```sh
   read -rs N8N_API_KEY && export N8N_API_KEY
   npx n8n-nodes-rpa machines migrate --control https://rpa.example.com --control-key-file client.key \
     --machine "RPA Desktop Runner=win-01"
   ```

   Add `--control-ca-file ca.pem` when RPA Control's certificate comes from your own authority, and
   `--url https://n8n.example.com` when n8n is not at `http://localhost:5678`. The API key needs the scopes `workflow:list`,
   `workflow:read`, `workflow:update`, `workflow:activate` and `credential:list`, and for `--apply` also
   `credential:read`, so n8n can test the credential.
3. Read the list, then run the same command with `--apply`. After `npx n8n-nodes-rpa setup --control` a project can hold
   several **RPA Control** credentials; a workflow in such a project ends in `NOT SWITCHED ... name one with
   --control-credential`. Add `--control-credential "RPA Control"` (the credential's name in n8n) and run it again.

It finds every **Run Steps** node that uses the runner directly. A credential holds an address and a token, not the name
of an enrolled machine, so the machine's name is never worked out: you give it with `--machine`, and the command checks
it against the machines RPA Control lists for the client key (the list **List Machines** returns). A name that is not
listed is reported as `NOT ENROLLED` and left alone, never replaced by a similar one; a revoked or released machine is
refused. With `--apply` each node it can switch gets **Desktop Connection** **Through RPA Control**, **Machine or Pool**
**One Machine**, the **Machine Name**, and the **RPA Control** credential in place of the runner credential. That is a credential the workflow's own project
owns or has shared in (never another project's, and the command shares none); with several, `--control-credential`
names one, and with none the workflow is reported and left alone. Before it writes, n8n tests that credential, and it
must reach the RPA Control at `--control`, where the machine names were checked. A workflow is switched whole or not at
all: when one of its nodes cannot be switched, none is, and the report says why. A dry run changes nothing. Nothing else in the workflow changes: not the other nodes, the
connections, the settings or the **Wait for a Free Machine** the node had. **Import Steps** nodes, which only pass the
runner credential on, are not touched. A published workflow is published again after the write, because n8n keeps the
published version until another is published. Run it again at any time: a node that is switched is no longer a use. With `--apply` the exit code is 0 when
every use was switched or none is left, and 2 when a use was not (`NOT ENROLLED`, `NOT SWITCHED`, no machine named), so
a script can tell; a run that writes nothing does not say it switched.
To go back, set **Desktop Connection** to **Direct** and pick the runner credential again.

## Sign Steps

Signs a **Repaired steps** item once a person approved it (**Approved** on), or records a rejection (**Approved** off).
No browser opens. Template **RPA: Import and approve a bot** and template **RPA: Approve by email** use it for you.

- **Approver Allowlist**: the addresses that may approve. Type it, not as an expression.
- **Check Only**: signs and records nothing. It gives the name of the RPA Site Login on the node and whether an approved
  version's signature fits the node's key and Site Login, as a run checks it (for a key-pair approval also this n8n
  instance and the instance policy's trusted keys). `signatureFits` is null when the node has no key to check with,
  and `false` for a signature that is not a key-pair approval.
  Only when it fits, `approvedVersion.stepTexts` gives each of that version's steps in the step list's words (400
  characters at most each), which **RPA: Approve by email** shows as what a changed step was.
  Template **RPA: Import and approve a bot** runs it before its review page.
- **The approval** is signed with the key pair of the RPA Step Signing credential: a key-pair approval
  (`pw-steps/3`, a value that starts with `pw3.`), bound to this n8n instance and valid for the instance policy's
  `maxApprovalDays` (3,660 days without one) ([Security](security.md#signing-and-approval)). It goes in the record's
  `signature`. A credential that still holds a shared key of release 0.2 signs nothing: it is a configuration error
  that says to make a key pair with `npx n8n-nodes-rpa setup --replace-signing-key`.
- **AI Repair** (on by default) and **Pictures** (off by default): the approver's choices on the review page, signed
  into the approval as its `ai`. An answer that is not a yes or a no counts as no.
- **Re-Sign an Approval** (off by default; type it, not as an expression): the input item is an `active` row of the
  steps table, re-signed with the node's key pair, steps unchanged. It needs RPA Step Signing and RPA Step
  Verification. It takes only a row whose key-pair approval was made on another n8n instance.
  - Such a row is re-signed only if that approval was made with the node's own key pair (the public key of its RPA
    Step Signing), verifies with that key in the node's RPA Step Verification for these steps, name and version, is
    not expired and not in Revoked Versions, and the steps pass the node's RPA Site Login. An approval of any other
    key, even one this instance trusts, is refused: re-signing changes the instance binding only, never the key. The
    new approval is bound to this instance and that Site Login, with the same approver and `ai`, an expiry no later
    than the source's (nor than today plus `maxApprovalDays`), and `rebound` naming the source's key, approver, time,
    Site Login and instance. The output is `{ id, name, version, signature, approvedBy, reboundFrom, resignedBy }`,
    `reboundFrom` being the source instance.
  - A key-pair row made on this instance is refused: one for another Site Login here is not re-bound.
  - A row whose approval is not signed with a key pair is refused with the `not_key_pair` message: approve its steps
    again.

  **Approved** is the confirmation, and whoever confirms must be on the **Approver Allowlist**. Only `signature` goes
  back into the row. `resignedBy`, who confirmed, is shown on the template's last page and is not stored in the row.
  The audit event is `bot.rebind`. Template **RPA: Approve
  by email**'s **Re-sign approvals** page uses it. With **Check Only**, `approvedVersion.otherInstance` is `true` for
  a key-pair row made on another instance that Re-Sign an Approval would take: it needs the node's RPA Step Signing,
  of which only the public key fingerprint is used. For browser steps, `approvedVersion.siteLogins` then gives the id
  of the RPA Site Login that approval is bound to (`approval`), the node's (`here`), `''` for none, and whether they
  are the same (`same`): Re-Sign an Approval binds the new approval to its own node's Site Login.
- **Approver**: where the approver comes from. **Approved By** (the default), or **Who Signed In to n8n on the Approval
  Form**: the n8n user who submitted the form page named in **Approval Form Page** (`Review and approve`), as n8n's
  form reports it. That form must use n8n User Auth. Nobody signed in there is refused, even with one address on the
  allowlist. The import form picks it from the form's **Authentication**.
- **Approved By**: who decided. It must be on the allowlist. Leave it empty when the allowlist holds exactly one
  address: that address is recorded. Not used when the approver is who signed in to n8n.
- **Write Steps** (desktop steps only): the numbers of the steps that save, post or submit (`16`, or `7, 9`). Sign
  Steps marks exactly those steps `"write": true` and says so in `writeLine`: `Signed as writes: step 16 (Click Save)`,
  or `Signed as writes: none`.
- **Optional Groups** (browser steps only): one group per line, as `first-last variable` (`9-14 exportSales`). Those
  steps are signed with `"runIf"` and run only when the run variable is `true` (false or no value skips them); the record says so in `groupLine`
  ([Optional groups](steps.md#optional-groups)).
- **Allowed Requests** (browser steps only): one request per line, as `step METHOD host/path`
  (`7 POST portal.example.com/export.asp`, or a ticked label `Step 7 sends POST portal.example.com/export.asp`). Each
  is signed on its step as `"allow"`, and the record says so in `allowLine` ([Allowed requests](steps.md#allowed-requests)).
  Steps that already carry `runIf` or `allow` are refused: the approver chooses them.
- It recomputes the hosts, forms, downloads and pop-up handlers of browser steps from the steps, and refuses an item
  whose steps, flags, change list or left-out lines changed after they were shown. A refusal reads
  `Sign Steps refused: <reasons>`.

Steps you wrote yourself get a Repaired steps item, and so approval and a signature, through [Import Steps](#import-steps)
with **Source** **Step Document (JSON)**.

## Import Steps

Turns a recording, code or a UiPath bot into steps for approval. It reads one file per input item, builds a draft step
list, and puts what passed on the **Repaired Steps** output, the item Sign Steps takes. Nothing it imports runs on a
schedule until a person approves it. Template **RPA: Import and approve a bot** puts a form in front of it
([Move a bot](../guides/move-a-bot.md)).

**Fields**
- **Runs On**: as in Run Steps ([Runs On](#runs-on)). **A Windows desktop app** hides RPA Browser, RPA Site Login and
  RPA Redis, **A browser** hides RPA Desktop Runner and RPA Control. A hidden slot is not passed on to the workflow
  file. The import form's **Import steps** has **Browser and desktop apps**, so that it passes on both kinds.
- **Share Login Breaker Across Workers (RPA Redis)**: as in Run Steps.
- **Source**: **Work It Out From the File** (by the file name: `.rpa-recording.json`, `.zip` or `.xaml`, `.js` or
  `.ts`, else by the JSON's shape; a `.py`, `.java` or `.cs` file gets the Playwright code refusal at once), **Chrome Recorder (JSON)**, **Playwright Code (JavaScript or TypeScript)**,
  **UiPath Project (ZIP or XAML)**, **Step Document (JSON)** or **RPA Recording**.
- **Input From**: **Binary File** (**Input Binary Field**, default `data`) or **Text** (**Recording or Code**, pasted).
  A UiPath project and an RPA recording come as a file. A file over 20 MiB is not read:
  `The file is larger than 20 MiB, so it was not read.`
- **Name** (required): the steps' name. A UiPath project gives one step list per sequence, named `<name>-1`,
  `<name>-2`. Every other source gives one list under the Name itself. A Name starting with `=` is refused.
- **Start URL**, **AI Repair**, **Goal**, **ID Pattern (Regex)** and **Expected File (First Version)** apply to browser
  steps. The Expected File's checks go onto the click that exports. Without an ID Pattern, a step document that reads
  rows is checked with the `idPattern` its steps state ([ID Pattern](steps.md#id-pattern)).
- **Options**: **Variables**, **One-Time Code Workflow**, **Code Timeout (Seconds)** (120) and **Login Breaker Reset Key**, as in
  Run Steps, and the quick operations' **Timeout (Seconds)**, **Max Seconds**, **Viewport**, **Also Allow These
  Sites**, **Allow Private Network**, **Debug Trace** and **Max Items**. **A Windows desktop app** hides Viewport, Login
  Breaker Reset Key and Debug Trace, which a desktop import never uses ([Runs On](#runs-on)). It has no **Wait for a Free Browser
  Session**: someone waits at the import form, so an import waits up to 60 seconds for a browser session, before its
  **Max Seconds**. **Approved Steps Workflow**: **RPA: Approved
  steps**, which the workflow file's **Run steps** call for the approved steps ([Templates](templates.md#rpa-approved-steps)); the setup
  command sets it, and left empty it is picked on each of those nodes. **Try Only** and **Sign-Ins Per Hour**: for coding agents
  ([AGENTS.md](../../AGENTS.md)). **Version**: the version the steps get (1 for a new bot). **Approved Before Hand-Over**: on
  when the workflow approves the steps before it hands the workflow file over, as the import form does; the file's notes
  then do not ask to import and approve the steps. **Import Form Name** and **Import Form Address**: the form the file's
  notes send the reader to, to change the steps or sign them again (empty: **RPA: Import and approve a bot**, no
  address). The import form sets both to its own workflow's name and address. **Hand Over a Place for Accounts**: the
  file puts **Get accounts** (a Data Table read, off, no table picked) before each browser Run Steps, and reads a
  password change's new password from each account's item; a Site Login's own import form turns it on. **Pool Name for
  the Workflow File**: with RPA Control in its slot, the pool the file's desktop **Run steps** go to, as RPA Control
  names it (typed, never an expression); `npx n8n-nodes-rpa setup --control-pool` sets it. The workflow file
  and its RPA nodes are named after the Name, never after the recording or the file.

**What is never imported.** A value typed into a password, PIN, secret or code field, or a value equal to the Site
Login's username or password, is never imported. A field counts as one when its type, label, name, ID or locator says
so, in English or another common language. A field that says nothing of the kind is not recognized. The sign-in
becomes one `signIn` step that types the credential's values (with `next` for a two-page sign-in). Without a Site
Login it is removed and the report says so. A UiPath TOTP activity becomes no step: the Site Login's TOTP Secret, or
the One-Time Code Workflow, gives the code. A "Stay signed in?" answer right after the sign-in becomes a `when` step.

**Imports do not write.** Imported steps that `submit` a form or download through a form post are refused before the
browser opens. Every session sends no form submissions or writes (**Requests That Only Read** still pass), and no rows
or files from these runs are delivered. A POST, PUT, PATCH or DELETE the steps' own page tries is stopped and
recorded with its step, method, host and path; one in the background lets the run go on, a form post that would load
a new page ends it. The review page lists them to allow ([Allowed requests](steps.md#allowed-requests)). When such a
form post ended the run, the steps go to approval partly replayed, with the line
`Partly replayed: steps 1 to 6 ran in the import's test run, which stopped at step 7. …`; a run that ends for another
reason fails the import, and its message lists what was blocked; a run that passed says so on its evidence line. Browser steps run once and are then replayed in a fresh browser, so allow about
twice **Max Seconds** per step list. On a site with an authenticator code, the import needs the Site Login's
**TOTP Secret** or **Options → One-Time Code Workflow**. One input item replays at most 10 browser step lists; each
one after the tenth is not tried: `not tried: an import replays at most 10 step lists`.

**Step documents.** Steps you wrote, as Run Steps takes them (at most 5 MiB), read as data: nothing in them is
evaluated. A document that does not parse is refused with the parser's message, for example
`Nothing was imported: the step document is not valid steps: steps[0] has unknown key "colour"`. The steps keep their
`{{var.name}}` values (the import's run takes them from Options → Variables) and are named by the import's Name as
version 1. A `signature` and `approvedBy` beside the steps are not imported. Browser steps are run and replayed like
any import. Browser steps that submit a form, download through a form, type a secret or change a password are not run:
they go to approval as written, marked
`Not replayed: these browser steps were never run by the import, because they submit a form, download through a form, type a secret or change a password. Check every step, each form's target and each download before you approve.`
Desktop steps go to approval without a replay, and a `write` mark in the document is removed for the approver to
decide. Likewise `runIf` and `allow` are removed from browser steps, with a note: the approver chooses them on the
review page. A variable a desktop step types into a password, PIN or secret field is a secret variable, as in a recording:
the generated workflow leaves it to **RPA Secret Variables**, and the review page asks about a key pressed in that
field unticked. Once approved, an import becomes the version that runs under its name, also when a higher version was active.

**UiPath variables.** A variable that desktop steps type or choose starts with the value the project gives it, in the
generated workflow and on the review page: the argument's default, or what the invoking workflow passes in (a plain
value, or a variable's default). Never for a variable that is secret anywhere in the project, whatever the letter
case, a name that reads like a password, PIN, secret or token, a value of the RPA Site Login, or a value the import
removed as a secret elsewhere: the report says so, without the value. A value set by an
expression is left empty. Start values are not part of the signed steps.

**Recordings.** A file the RPA recorder saved (`.rpa-recording.json`, format `rpa-recording/1`, at most 5 MiB and
400 events, 200 steps) becomes one desktop step list under the Name. A variable the person made keeps its recorded
value as its start value in the generated workflow, except a secret. The import refuses a recording with a key the
format does not have, a value left in a field marked secret or named like a password, or a value of the RPA Site
Login. A step found by a row position (`Vendor Row 1`) is reported, because a later run acts on whatever is in that row.

**Outputs**
- **Repaired Steps**: one item per step list that passed the replay or goes to approval as written. Steps the import
  could not translate, or dropped in a way that changes what the bot does, are on each item as `leftOut`, and the
  review page and emails show them.
- **Data**: `{ report, drafts: [{ name, steps, adopted, code?, reason?, traceRef?, secretVariables?, mayBeTypedInto? }], workflowName? }`.
  A step list that types a secret names its variables in `secretVariables` and where they are typed in `mayBeTypedInto`
  (the app's file name, or the start site's host): never a value. The report lists
  every step that was not translated, dropped, converted or removed as a secret. Steps that cannot be proved (no ID
  Pattern, no file check) come out here with `adopted: false` and the reason, never on Repaired Steps. Binary
  `workflow` (`<name>.workflow.json`) is an n8n workflow that runs the steps: **Run steps** with **Steps From** set to
  **An Approved Bot**, the step list's name typed in **Bot Name**, so the node gets the approved version from **RPA:
  Approved steps** itself ([Steps from an approved bot](#steps-from-an-approved-bot)), a manual trigger and a switched-off **On a schedule**. A step list
  whose name holds `{{`, which Bot Name does not take, gets a **Get active steps** node before its **Run steps** instead,
  as earlier versions wrote for every step list. For a UiPath project it also holds the rest of the bot (If,
  For Each, Excel, HTTP, email and delays as n8n nodes, with notes on what was not translated). Its browser **Run
  steps** keep the import's **Max Seconds**, **Also Allow These Sites** and **One-Time Code Workflow**. They have
  **Allow Private Network** on only when the import had it on, typed as a plain value, and their note says so.
  Every run writes the run log: **Create run log table** makes `playwright_runs` when it is missing, **Log run**
  shapes and **Write run row** writes one row per successful run, and the error output goes to **Log failed run** and
  **Write failed run row** (the row has the error code) and then **Stop and Error**, so a failed run shows as failed.
  One **Log run** and one **Log failed run** serve every **Run steps**. To be told of a failure, choose an Error
  Workflow in the workflow's settings.
  Each **Run steps** has the import's RPA credentials picked, by name and id, never a value: a browser one gets the
  RPA Browser, the RPA Site Login and the RPA Step Verification, a desktop one the RPA Desktop Runner and the RPA
  Step Verification. RPA Step Signing is never passed on: a workflow that runs steps holds no key that approves. Each also has **Runs On** set to its kind, so a desktop one shows three slots. The last two come from the slots marked "only passed on to the workflow file", which the import never
  reads. With RPA Control in its slot, each desktop **Run steps** gets RPA Control and the RPA Step Verification
  instead, with **Desktop Connection** Through RPA Control, **Machine or Pool** A Pool and **Pool Name** from **Pool Name
  for the Workflow File** (left empty to fill in when that is empty), and no RPA Desktop Runner, even when that slot is
  set too. The work queue nodes read the **RPA Queue** credential, which is left to pick. A slot left empty is left to pick. Imported into another n8n, or once a picked credential is deleted, n8n
  takes the only credential of that type with the same name, and otherwise asks for one on the node.
- **Error output** (output 2): a configuration problem, nothing imported, or every step list failed.
  The first failed step list's trace and screenshot are binary `trace` and `screenshot`; each other failed list's
  trace is `trace-<n>`, named in its draft's `traceRef`.

Import messages, word for word:
- `The recording signs in: attach an RPA Site Login so the import can sign in without the typed password.`
- `Imported steps that submit a form or post to download cannot be adopted: repair and import never write.`
- `These steps read no rows, download no file and take no screenshot, so there is nothing to prove: the draft is returned for review but cannot be signed.`
- `These steps <what they do>, but <what stands in the way>: the draft is returned for review but cannot be signed.`, for
  steps a replay cannot prove as they are: a download without a check that names the file or its columns, a download or
  screenshot inside `paginate`, a PDF or read step, or rows together with files.
- `These steps read rows, but a step that reads them has no idPattern, so the replay cannot check the rows: the draft is returned for review but cannot be signed. Give each extract and extractTable step an idPattern, the shape of the ID every row has, such as INV-\d{4}.`
- `Only JavaScript or TypeScript Playwright code can be imported; record with --target javascript.`
- `Nothing in this file could be turned into steps.`
- `The imported steps ran, but replaying them in a fresh browser did not pass the proof, so there is nothing to sign`, followed by the reason.

## List Machines

Lists the Windows machines of the pools the **RPA Control** credential's client key may use, one item per machine. It
asks RPA Control once, however many items come in, and needs no browser: **Options** do not apply. A key sees only its
pools (`control key create --pools …`), so give each team a key of its own; a key that reaches no machine gives no item,
and the nodes after it do not run. RPA Control answers a client key and never the admin key, which n8n does not hold.
When an [instance policy](instance-policy.md#the-keys) has `services.control`, that list must hold the URL.

| Field | What it is |
|---|---|
| `name`, `pool` | As RPA Control names them. |
| `status` | `pending` (waits for `control approve`), `active` or `revoked`; `released` after `control release`. |
| `online` | The machine's connector is connected and has sent a heartbeat recently. |
| `busy` | A run is in progress on the machine, or RPA Control reserved it for one. `false` when it is offline. |
| `version` | The connector's version, or `null` when RPA Control never saw it. |
| `lastSeen` | The time of the latest heartbeat (UTC), or `null` when never seen. |
| `policyHash` | The SHA-256 of the policy the machine last declared, or `null` when it sent none. Declared by the machine, not checked. |

The errors are the credential test's: a refused client key, an address that is not RPA Control, an RPA Control older
than the node ([Errors](errors.md#list-machines)).

## Work queues

RPA Queue keeps work queues: named lists of items, each with a payload, that bots work one at a time, each item under
a lock that runs out ([protocol](rpa-control-protocol.md#work-queues)). One workflow adds items; another gets one
execution per item from the [RPA Queue Trigger](#rpa-queue-trigger), runs its bot, and completes the item. The seven
operations and the trigger use the **RPA Queue** credential only, and no browser: the node's browser **Options** do
not apply (Add Queue Items has its own **Options**: **Priority** and **Defer Until**, and Get Queue Item has **Include
Payload**). Its client key comes from
`queue-key` in the RPA Queue container, or from `control key create --queues invoices,payroll` through RPA Queue's
admin listener ([Install RPA Queue](../install/rpa-queue.md)), and must name each queue it uses: a queue the key does
not name and a queue that does not exist both fail `forbidden`. When an [instance
policy](instance-policy.md#rpa-queue-addresses) has `services.queue`, that list must hold the URL. With
`services.control` set and no `services.queue`, every RPA Queue credential is refused.

The **RPA Queue** credential:

- **RPA Queue URL**: RPA Queue's address with its host name, `https://`, or `http://` for localhost and 127.0.0.1
  only. It must be the address after the `@` of the Client Key.
- **Client Key**: the whole line `queue-key <queue>[,<queue>…]` printed in the RPA Queue container: the key
  (`rpa_ck_…`, shown once), then `@` and the address it belongs to. The key is sent to that address only, never
  through a proxy or after a redirect.
- **CA Certificate**: only for an RPA Queue whose certificate comes from your own certificate authority. When it is
  filled, n8n trusts only that authority for RPA Queue.

n8n tests the credential when you save it: RPA Queue reads the review list with the key. A
key RPA Queue does not accept fails with `refused the client key (unauthorized)`, an audit key or a read-only key
fails saying it is not a key for queues, and any other answer says the address is not RPA Queue.

**Every item must reach Complete Queue Item.** Every item a workflow claims must reach Complete Queue Item, on success
and on failure: set On Error to Continue (using error output) on the nodes after the claim, and send that output to
Complete Queue Item as a System Failure. An item that is never completed goes to review when its lock runs out, and a
person must decide it.

**Never put a secret in a payload.** RPA Queue stores a payload as given, hands it to every claimer and shows it to
its admins. Put the name of an n8n credential in it instead. No log line of the node holds a payload, a result or an
error text: only the queue, the item's id and RPA Queue's code.

A failed request names the queue or the item and RPA Queue's code, never a value of the answer
([Errors](errors.md#work-queues)).

A queue end to end, and when to use one rather than One Session for All Items: [Many items and long
work](../guides/long-work.md).

### Add Queue Items

Adds one queue item per input item. The node sends them in adds of up to 100 items (and 16 MiB) per queue, each one
transaction in RPA Queue.

| Field | What it does |
|---|---|
| **Queue** | The queue's name: 1 to 63 letters, digits, dots, underscores or hyphens. |
| **Payload** | A JSON object of at most 256 KiB: what the bot needs, for example the invoice number and the amount. Never a secret. |
| **Reference** | The item's own key, unique in the queue, such as an invoice number. Strongly advised (below). |
| **Options** | **Priority**, 0 (the default) to 100: a higher one is claimed sooner. **Defer Until**: not claimed before then, at most 30 days ahead. |

Each item comes out as `{ queue, id, reference, added }`. An item whose reference the queue holds already is not added
again: it comes out with `added: false` and the `id` of the item that holds it, and is not an error.

**Use a reference.** An add whose answer was lost (a timeout, a dropped connection) is not sent again by the node: its
items fail `outcome_unknown`, since they may have been added or not. Run them again with a reference on each item, and
the ones that were added are skipped. Without a reference, adding them again may add them twice. The node sends an
add again only when it reached the replica of RPA Queue that does not lead (`not_leader`), which added nothing: with
two replicas about half of the first tries do, and the add is sent again within a fraction of a second.

### Get Next Queue Item

Claims up to **Max Items** (1 to 50) items of a queue at once, without waiting, for a workflow that claims on its own
schedule; the [RPA Queue Trigger](#rpa-queue-trigger) is the usual way. Each claimed item comes out as its own item.
An empty queue gives no item, and the nodes after it do not run. **Lock Time (Seconds)** (30 to 3,600, **900** by
default) is how long each item stays locked: RPA Queue grants at most its queue's lock setting, 3,600 seconds unless
set otherwise, and the item says what was granted in `lockSeconds`. The claim's `watcher` is the workflow's id and the
node's id. A claim whose answer was lost is not sent again: the items it took go to review when their lock runs out.

| Field | What it is |
|---|---|
| `id` | The item's id in RPA Queue. |
| `queue` | The queue it came from. |
| `reference` | Its reference, or `null`. |
| `attempt` | Which attempt this is: 1 on its first claim. |
| `deferrals` | How often the item was deferred: 0 until its first defer. |
| `lockToken` | What Complete, Extend and Defer send back. Never shown in a log. |
| `lockedUntil`, `lockSeconds` | When its lock runs out (UTC), and the lock RPA Queue granted. |
| `payload` | The payload: the JSON value that was added (an object's names can come back in another order, a number as `1` for `1.0`). |

### Complete Queue Item

Records a claimed item as done or failed. **Item ID** and **Lock Token** come from the RPA Queue Trigger's item by
default (`{{ $('RPA Queue Trigger').item.json.id }}` and `.lockToken`); with Get Next Queue Item, map them from its
item. An item without a lock token, such as one from a test run of the trigger, is refused before anything is sent.

| Field | What it does |
|---|---|
| **Outcome** | **Done**; **Business Failure**: a business rule refused the item, final, never tried again; or **System Failure**: something broke. |
| **Result** | Optional: a JSON object of at most 256 KiB, kept with the item. Never a secret. |
| **Error Text** | With a failure: why, kept with the item, cut at 8,192 characters. By default the `error` of the item that comes in, such as Run Steps' error output. |
| **A Write May Have Gone Out** | With System Failure. On, the item goes to review and is never tried again by itself. |

System failures are tried again only when the bot says nothing was written; everything else goes to review. **A Write
May Have Gone Out** is on by default (`{{ $json.details?.nothingWritten !== true }}`): it is off only when the item that
comes in is a Run Steps error item that says nothing was written (`details.nothingWritten: true`,
[Errors](errors.md)). Run Steps says so only when it knows: a refusal before the run, or a run that failed before any
write left. A system failure with nothing written goes back to the queue while the queue's attempts (3 by default) are
not used up.

The item comes out as RPA Queue answers it: `id`, `status`, `attempt`, `deferrals`, and `failureKind` once it failed. A status or
failure kind this version does not know is passed on as it is. A complete whose answer was lost is sent again, up to 3
times in all: RPA Queue applies it once. When none was answered, the item fails `outcome_unknown`: do not run its
work again. A complete answered with a server error (a 5xx, from RPA Queue or from what is in front of it) is sent
again for up to 15 seconds, and then fails with that error. When a complete sent again is answered `lock_lost`, the
item fails `outcome_unknown` instead: the first send may have recorded the outcome, and the item may since have gone
on to another attempt or another claimer. Do not run its work again: the item's state in RPA Queue says which.

### Get Queue Item

Reads one item of a queue as RPA Queue has it now, and changes nothing. A workflow uses it to find out what happened to
an item it added, for example to answer a status request: by its reference, or by the id Add Queue Items gave it.

| Field | What it does |
|---|---|
| **Find By** | **Reference** (the default) or **Item ID**. |
| **Queue**, **Reference** | By reference: the queue's name, and the reference the item was added with, 1 to 256 characters. |
| **Item ID** | By id: the id RPA Queue gave the item, for example `{{ $('Add Queue Items').item.json.id }}`. It has no default. |
| **Options** | **Include Payload**, off by default: the item's payload comes out too. RPA Queue records each such read in its audit trail (`queue.peek`). |

Each input item gives one output item, the record as RPA Queue answers it:

| Field | What it is |
|---|---|
| `id`, `queue`, `reference` | The item's id, its queue as RPA Queue names it, and its reference when it has one. |
| `status` | `new`, `deferred`, `in_progress`, `done`, `failed` or `review`. A status this version does not know is passed on as it is. |
| `final` | Whether RPA Queue does nothing more with the item by itself. |
| `attempt`, `deferrals` | The attempts it has had, and how often it was deferred. |
| `failureKind` | `business` or `system`, once it failed, or went to review by a failure. `cancelled` once an administrator cancelled it while it waited. |
| `reason` | In `review` only: `submitted`, `deferred` or `lock_expired`, as in [List Review Items](#list-review-items). |
| `createdAt`, `updatedAt` | When it was added, and when it last changed (UTC). |
| `lockedUntil` | While `in_progress`: when its lock runs out. |
| `deferUntil` | While `deferred`: when it can be claimed again. |
| `result`, `error` | The result and the error text its claimer gave when it completed it. |
| `payload` | Only with **Include Payload**. |

`final` is `true` for `done`, `failed` and `review`: a workflow that tells someone how an item ended does so once
`final` is `true`. For `review` a person decides next and may send the item back to run, so read the item again when
the later outcome matters.

An id no item has, an item of a queue the client key does not name, and a reference the queue does not hold all fail
`not_found`. With On Error set to **Continue (using error output)**, that item comes out of the error output, so a
status webhook can answer 404. By reference, a queue the key does not name fails `forbidden`, as an add there does. An
empty **Item ID** or **Reference**, or a reference longer than 256 characters, is refused before anything is sent. A
read that reaches the replica that does not lead (`not_leader`) is sent again, as the other operations are.

### Extend Queue Item Lock

Keeps a claimed item locked for **Lock Time (Seconds)** from now (30 to 3,600, at most the queue's lock setting), for a
bot that runs longer than its lock. It comes out with `id`, `status`, `attempt`, `deferrals`, `lockedUntil` and `lockSeconds`. An
extend whose answer was lost is sent again, up to 3 times in all, and one answered with a server error for up to 15
seconds. An item whose lock ran out cannot be extended: it fails `lock_lost`.

Run Steps with **Keep Queue Item Locked** on extends the lock by itself while it runs, 2 minutes at a time, so the work
queue patterns have no Extend step. Use Extend Queue Item Lock before a node after Run Steps that can take longer than
2 minutes.

### Defer Queue Item

Gives a claimed item back, not to be claimed before **Defer Until** (30 seconds to 30 days ahead), for example when a
system it needs is closed, or when Run Steps was refused because nothing could take the run
([A run refused for lack of capacity](../guides/long-work.md#a-run-refused-for-lack-of-capacity)). Its attempt is given back: its next claim has the same `attempt` number. Its
`deferrals` count goes up by one. It comes out with `id`, `status` (`deferred`), `attempt`, `deferrals` and
`deferUntil`.

**Send to Review After (Deferrals)** (0 to 10,000, **0** by default: never): when the item was deferred this often
already, RPA Queue does not defer it but puts it in review, with the reason `deferred`, and gives its attempt back:
nothing ran. It then comes out with `status` `review`. The work queue patterns set it to 30
([Past the limit](../guides/long-work.md#past-the-limit-a-person-decides)). A service older than the field defers
the item anyway, and the node then fails saying that the service must be updated to use the field. A defer is sent once: when its answer was lost it fails
`outcome_unknown`, and an item that was not deferred goes to review when its lock runs out.

### List Review Items

Lists the items in `review` of the queues the **RPA Queue** credential's client key names, one item per queue item:
the ones a person must decide. An item goes to review when its claimer reported a system failure after a write may
have gone out, when its workflow deferred it as often as it allows, or when its lock ran out with no result. It asks RPA Queue once, however many items come in, and has
no field of its own: the queues come from the key. It reads the oldest 100 at most; none in review gives no item, and
the nodes after it do not run. No item holds a payload, a result or an error text. **RPA: Operations** uses it to
mail each item once when it goes to review ([RPA: Operations](templates.md#rpa-operations)).

| Field | What it is |
|---|---|
| `queue` | The item's queue, as RPA Queue names it. |
| `id` | The item's id. |
| `reference` | The item's reference, or `null` when it has none. |
| `attempt` | The attempt the item was on. |
| `deferrals` | How often the item was deferred. |
| `reason` | `submitted`: its claimer reported a system failure after a write may have gone out, so running it again may make that write twice. `deferred`: its workflow deferred it as often as **Send to Review After** allows, so nothing ran on its last try and there is nothing to check first. `lock_expired`: its lock ran out before its claimer reported a result. |
| `since` | When the item went to review, or when its claimer last reported on it since (UTC). |
| `total` | How many items of the key's queues are in review, listed or not. |

A person decides each one: on the console's **Queues** page, or with `control item resolve <id> --to new|done|failed`.
`new` runs the item again, `done` and `failed` end it. The errors are List Machines' ([Errors](errors.md#list-review-items)).

### A feed that hands out nothing while items wait

**What to look at.** `control feeds list` shows, for each thing the queues feed, its **RUNS AT ONCE** and **IN
PROGRESS**. When **IN PROGRESS** equals **RUNS AT ONCE** and **READY** stays above 0, the feed hands out no item.
`control items <queue> --status in_progress` lists the items in progress, with the time since each last changed in
**SINCE**.

**What it means.** When nothing runs although items are in progress, and their **SINCE** grows, those items are held
by executions that no longer exist. Each still counts toward the limit until its lock runs out and RPA Queue puts it in
`review`. With **Keep Queue Item Locked** on Run Steps that takes about 2 minutes. An item whose execution was lost
before Run Steps started is held until the trigger's **Lock Time (Seconds)**, 900 by default.

**The way out today.**

1. Raise the limit, so that new items run while the held ones wait: `control feeds set <feed> --limit <n>`.
2. Once the held items have reached `review`, set the limit back with the same command.
3. Decide each item in review, on the console's **Queues** page or with `control item resolve <id> --to new|done|failed`
   ([List Review Items](#list-review-items)).

## RPA Queue Trigger

A trigger node, **RPA Queue Trigger**, that starts the workflow once for each item of a queue. It waits for items by
asking RPA Queue for the next ones, each request waiting up to 25 seconds, and starts one execution per item, with
the item's fields as Get Next Queue Item gives them. It runs on n8n's main process (in queue mode with several mains,
on the leader only), and needs the **RPA Queue** credential.

Every item a workflow claims must reach Complete Queue Item, on success and on failure: set On Error to Continue (using
error output) on the nodes after the claim, and send that output to Complete Queue Item as a System Failure. An item
that is never completed goes to review when its lock runs out, and a person must decide it.

| Field | What it does |
|---|---|
| **Queue** | The queue's name. The client key must name it. |
| **Items at Once** | The most items of this queue this workflow works at the same time, 1 to 100 (1 by default, 100 in the work queue patterns): this workflow's share. How many run at once is decided by the limit on runs at once of what the queue feeds, shared by every queue and workflow that feeds it ([How many items at once](../guides/long-work.md#how-many-items-at-once)). Lower Items at Once only to keep this workflow below that limit, for example to the Site Login accounts its items use. An item counts until Complete Queue Item records it, Defer Queue Item gives it back, or its lock runs out. RPA Queue keeps the count, for this workflow's trigger on any main. |
| **Lock Time (Seconds)** | As for Get Next Queue Item: 30 to 3,600, **900** by default, long enough for the bot to wait for a machine and run. |

**A test run claims nothing.** In the editor, a test shows the next item of the queue (`peeked: true`, without
`lockToken`): it does not lock it or count an attempt, and Complete Queue Item refuses it. Publish the workflow to claim
items.

**When it stops.** The trigger asks again by itself, after a growing wait, when RPA Queue does not answer, answers
with a server error or is busy. With two replicas, a claim that reaches the one that does not lead (`not_leader`,
about half of the first tries) is asked again within a fraction of a second, and does not lengthen that wait. When
for a minute every answer is `not_leader`, no replica leads, and the trigger asks every 30 to 45 seconds (longer when
RPA Queue's `Retry-After` asks for it) until another answer comes. It stops, and n8n shows its message and tries to start it again later, on any other answer: for example when RPA Queue
refuses the client key (`unauthorized`) or the queue (`forbidden`), or does not answer as RPA Queue. It stops too when the instance policy does not allow the
credential's address: the policy is checked when the trigger starts, before any
request, and again before each request. A refusal by the policy is recorded as `policy.refuse`
([Audit events](audit-events.md)).

**Items claimed as it stops go back.** When the trigger stops (the workflow is unpublished, or n8n shuts down) while
a claim is being answered, the items of that answer start no execution. The trigger gives each one back with Defer Queue
Item, to be claimed again 45 seconds later: its attempt is kept and its deferrals count one more. This is best effort
and never holds up the stop: it sends one request per item (again only when it reached the replica that does not
lead) and gives up after 5 seconds. An item it could not give
back stays in progress until its lock runs out and then goes to review, as before. The log line names the item ids
only. A claim cut off before its answer arrived gives nothing back: its items go to review when their lock runs out.

**About 100 published triggers per client key.** A published trigger keeps one request waiting, and RPA Queue holds
at most 100 waiting requests per client key. Give more triggers another client key; the next one over is refused
`rate_limited` and asks again.

**The client key goes only to its address.** The trigger sends the client key only to the RPA Queue URL the key is
bound to, through the same code as the operations, and never follows a redirect.
