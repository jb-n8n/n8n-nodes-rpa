# Templates reference

**For:** whoever builds bots or sets up n8n for them. **What:** every workflow the package ships, what each node does,
and the two Data Tables they use.

The package ships workflow templates in `packages/n8n-nodes-rpa/templates/` (also in the npm package's `templates/`
folder). Import one with **⋯ → Import → From File** in a new workflow. In some n8n versions the **⋯** menu says
**Import from File**. A green note lists what to pick, in order: **Set once**, or, on the two first examples, **Before
you click Execute** and **Check the connection**. **RPA: Approved steps** and **RPA: Coding agent access**, which the
setup command sets up, have grey notes only.

| File | Workflow | What it does |
|---|---|---|
| `example-hello-world.json` | `RPA example: Hello world` | A first screenshot and a table from the sandbox site ([Browser bot guide](../guides/browser-bot.md)) |
| `example-connection-check.json` | `RPA example: Connection check` | One screenshot of the URL in **Site to check**: shows the browser reaches your site before anyone writes steps |
| `example-scheduled-bot.json` | `RPA example: Scheduled bot with self-repair` | Runs every 6 hours: the newest approved steps, a run log, your destination, an alert. A chat model builds the first version from a Goal and repairs the steps when the site changes |
| `approve-by-email.json` | `RPA: Approve by email` | Approval by email: emails the evidence, waits for a person's answer, signs the steps |
| `approved-steps.json` | `RPA: Approved steps` | The one way a bot reads what was approved: the workflows that run bots or ask for their approved steps call it instead of reading `playwright_steps` themselves; only the import form, **RPA: Approve by email** and **RPA: Operations** use the table directly. The setup command makes it, publishes it and picks it on the import form and **RPA: Coding agent access**; elsewhere you pick it ([RPA: Approved steps](#rpa-approved-steps)) |
| `import-and-approve-a-bot.json` | `RPA: Import and approve a bot` | A form: upload a bot, review and approve it on the next page, download the workflow that runs it ([Move a bot](../guides/move-a-bot.md)) |
| `one-time-sign-in-code.json` | `RPA: One-time sign-in code` | The workflow for **Options → One-Time Code Workflow**: returns a sign-in's one-time code from an email, an authenticator app on the Windows machine, or a person who types it ([When the site sends a one-time code](../guides/many-accounts.md#when-the-site-sends-a-one-time-code)) |
| `coding-agent-access.json` | `RPA: Coding agent access` | The workflow coding agents call through the n8n MCP: try a step document (every write blocked), send it for approval by email, and read what is approved and what the setup lacks. The setup command makes it and brings it up to date on every run, keeping what you set on **Try steps** and **Import for approval** (such as **Allow Private Network**, **Debug Trace** and **Also Allow These Sites**); it never signs ([AGENTS.md](../../AGENTS.md), [Security](security.md)) |
| `operations.json` | `RPA: Operations` | Keeps the two Data Tables small and alerts by mail: a daily clean-up of old rows, a check every 5 minutes of the Windows machines, the approved versions and the work queue items in review, and a mail when a bot workflow fails. `npx n8n-nodes-rpa setup --alerts <address>` sets it up ([RPA: Operations](#rpa-operations)) |

Workflows imported from 0.2.0 or earlier keep the numbered names they had until you rename them. The setup command
renames the import form and **RPA: Coding agent access** itself, and everything that finds one of these workflows by its
name accepts the old name too ([Changelog](../../CHANGELOG.md)).

Each workflow carries a version stamp: a hidden parameter on its RPA nodes, or a grey note named **RPA workflow** when it
has none. After an upgrade, `npx n8n-nodes-rpa setup` brings the workflows you imported up to date
([Upgrade the node](operator.md#upgrade-the-node)).

The import form and **RPA: Approve by email** create the two Data Tables when they are missing, first, before anything
reads or writes them. The scheduled bot example and the workflow the import form hands over create only the run log,
`playwright_runs`: they get approved steps from **RPA: Approved steps**, which reads `playwright_steps` and creates
nothing.

## RPA: Import and approve a bot

- **Settings**: `approval` is `on this form` (the default) or `by email`. `showDetails` (false) puts each step list's
  safety flags, evidence and change list on the review page.
- **By email**, **Approval by email?** sends each step list to **Approve steps** (RPA: Approve by email), except one
  that needs a request allowed: its test run stopped at a request it sends (partly replayed) or blocked one. By email
  no request can be allowed, so the last page says that list was not sent, why, and to approve it on this form. The
  last page counts as waiting only the step lists **Approve steps** started an approval for: with the node turned
  off, it says that nothing was sent. An update by the setup command keeps **Approve steps** on when it was on with a
  workflow picked.
- **Import a bot** asks for the **Bot file**, **Source (optional)** and **Name for the steps**. For every upload but an
  RPA recording and a step document it asks on a second page, **The file it downloads**, for a file name pattern and
  required columns. Leave both empty when the bot downloads nothing in a browser. A step document's download steps
  carry their own checks, so it is not asked: **Read the upload** reads the file's text (a file of at most 5 MB that is
  not a ZIP, XAML, code or a recording) and **Asks about a download?** looks for the step document's shape.
- **Bot file** may be left empty to change an approved bot or sign it again. **Approved bots** reads the rows of
  `playwright_steps` (the `active` ones are the approved bots), and **Change or sign again** shows the newest active steps of the name typed, to read
  and copy, a required choice, **Sign the approved steps again, unchanged**, **Change values** or **Change the steps
  as JSON**, and one box that is empty to start with. **Change values** is offered when the steps hold 1 to 80 values
  and control names that a text field can hold; otherwise the page says why it is not. **Choice fits the box?** lets through only sign
  again or change values with the box empty or holding the approved steps unchanged (compared as JSON), or change as
  JSON with text in it; any other answer goes back through **Page answered?** to **Change or sign again**, which then
  says at its top what to correct and keeps the choice and the pasted text. A page not answered in time ends on
  **Choice and box differ**, and nothing is imported or signed. The change page, the values page, the question below
  and the review page wait 10 minutes for an answer, and say so; the other pages wait an hour.
- **Change values** (after **Change values?**) is the values page. **The bot to change** lists, in step order, the
  text a step types and the option it chooses (browser and desktop) and the address a browser step opens, each with
  its step's number and the review page's words (`4. Type into To: typed value`), and before it the name a browser
  step finds its control by, in the comparison's words (`3. Click: control name`, `4. Type into: field label`, visible
  text). Each gets a text field holding the approved one; a name's field is required. A control found by a selector, a
  test id, its role alone or its position, and desktop controls, are changed as JSON (the page names the first four).
  Role, exact match and fallbacks stay as they are. A value with `{{` (a variable, or the desktop export folder), one a field cannot hold as it is (`<`,
  `>`, a line break, a space at an end) and several options are shown as text, without a field. **Values to steps**
  puts only the changed values and names into the approved steps, each at the place it was listed, as text; a step's own
  description gets the new value wherever it quotes the old one, and nothing else changes. A value with `{{` is
  refused (steps read it as a variable, and they have no way to say "literal"): **Values taken?** then ends on **Value
  not taken**, which says why, and nothing is imported or signed; so does the values page not answered in time. With
  no value changed, the steps are the row's own, as for sign again. The field names (`value_4`, `name_3`) can be filled from an
  address only through the first page's, which **Plain address?** refuses.
- **Compared with the approved version** takes the steps to review: signed again, the active row's steps as **The bot
  to change** read them from the table (they never pass through the browser); values changed, the approved steps with
  the new values (no value changed: the row's own steps, and the line adds `No value was changed on the values page:
  approving signs these steps again as they are.`); changed as JSON, the text in the box. It also gives the review
  page its first line: unchanged,
  or which steps differ and how. The two step lists are lined up first, so a step taken out or put in moves no later
  step: steps removed by their old number and description (`removed: step 17 ("Click Vendor Row 1")`), steps added
  by their new number (`added: step 19`), a step that moved unchanged by its old number, description and new number
  (`moved: step 3 ("Open the list") is now step 8`; a move that keeps its number is named by the steps it passed; this
  list alone ends in `and N more` after three), and each changed step, a moved one included, by its number
  (`step 16 (now step 15)` when it moved) and its changed values, old → new (`step 6: typed value "2026-09-15" →
  "2026-09-30"`, in the review page's words: typed value, chosen option, address, description, control name, field
  label, visible text, selector), each on one line and cut at 60 characters, `several fields` for a step with more than
  three. Three changed steps are shown so; every other one follows by its number (`and more changed: steps 12, 14`).
  Every removed and added step number is listed. A step taken out in one place and put in another counts as the same
  step when it is the same, or when its description appears once on each side. When the part that differs is too long
  to line up (more than 250,000 pairs of steps, or more than 2,000 steps on either side), the steps are compared in
  place, step n with step n, every differing step is listed by its number, and the line says so. **Review** sends those steps to **Import steps** as a step document, then to the same review
  page and **Sign steps**. Text that is not a step document ends on **Import failed**, which says the old version keeps
  running.
  The steps get the next version: **Import steps → Options → Version** is one more than the highest version any row
  of that name has, active, rejected or superseded, read by **The bot to change** (never from the box). A rejected
  attempt keeps its number and the next attempt takes a new one, and an answer is refused when another one of that name
  came first (see the review page below), so the table holds two rows of one name and version only when two answers
  came within a moment of each other (see below). The review page names the version that runs: `version 2, replacing version 1`, or after a rejected
  attempt `version 3, replacing version 1`. Signing the same steps again also gives the next version: it is a new
  approval. The workflow that runs the bot
  gets the newest active row on each run, so it keeps running. Approved, the new row supersedes the old one. Rejected, the old one keeps running. This path gives no workflow file:
  the bot's workflow exists already. A name with no active row ends on **No approved bot**, which lists the approved
  names.
- Before **Change or sign again** shows any step, **Sign steps** checks the version that runs now (**Check Only**, as
  below) and **Change page next?** sends that check to **Fits this form?**. When its signature fits (or there is
  none, or no key to check it with), the change page follows. When it does not fit, **Approved on another form?**
  asks first, with no step on the page and no answer chosen: `This bot was approved on another import form: take me
  back` ends on **Change it on its own form** (nothing is shown, imported or signed; the About note of the bot's
  workflow names the import form that approved it, and this form cannot list the others), as does the page not
  answered in time; `I changed the signing key or the row was changed: show me the steps to read and sign again`
  goes on to the change page and to the review page with its warning. Only that answer goes on (**Sign it again
  here?**); the first page's address cannot fill it in (**Plain address?**).
- Two `active` rows of one name (two approvals saved at the same moment, or a row added in the table by hand): a run
  uses the one of the highest version, and of two of one version the one saved first (n8n orders them by id). The
  table read cannot check a signature, so when that row is not a signed one, the run is refused as `script_untrusted`;
  it does not fall back to another row. On the form, the change page shows that row and says how many are active, and
  the question above (or the review page's warning) says it does not fit. Nothing on the form writes to the table
  before an approver signed: an approval's **Supersede older versions** marks every active row of the name saved
  before the new one `superseded`, whatever its version, so the name has one active row again.
- **The approved version** lists the stored rows to check: the version that runs now and, for an upload of several
  step lists under running names (`<name>-1`, `<name>-2`), the running row of each; **Rows to check** gives each to
  **Sign steps**' check. A list whose row does not fit is called the stored version on the review page, never the
  approved one and never unchanged, and the warning shows; a list whose row the check did not reach says to read
  every step.
- Before the review page, **Sign steps** runs with **Check Only** on (on the change path it has already run so once,
  before the change page, and it runs so again after edited steps from the review page are imported): it signs
  nothing; it signs only the step lists the review page decided, which reach it through **Step lists to sign**. A
  check it refuses ends on **Not checked**, which says why and that nothing was signed. It gives the name of the
  RPA Site Login it signs for, and after **Change or sign again** it checks the approved version's signature with its
  own signing key and Site Login, and that the row's name and version are the ones its steps were signed with, as a run
  checks them. **Checked?** and **Change page next?** send that to the review page. The page's opening
  lines name the Site Login (desktop steps are signed for the app they start, without one). When the approved version
  does not fit, a warning at the top says so: it was signed for another Site Login than this form's (browser steps),
  or with another signing key, or its row was changed after it was approved. The page cannot tell which, so it says to
  read every step before approving: approving signs the steps shown with this form's key, which is the way back after
  a new signing key. For browser steps it first says: if the bot was approved on the import form of another Site
  Login, change it on that form, because approved here it would run only with this form's Site Login. Its
  first sentence stands again directly above the **Decision**. The page does not refuse. The comparison line then
  never calls that version approved and never says unchanged: `<name>: these are the steps of the stored version 4,
  whose signature does not fit this form (the warning says what that can mean).`, or `changed from the stored
  version 4, whose signature does not fit this form: …`, on the change path and for an upload alike.
- **Import steps** hands over a workflow file named after the bot. On a Site Login's own form (its title starts
  `Import a bot for`, as the setup command makes it) its **Options → Hand Over a Place for Accounts** is on: the file
  has **Get accounts**, off until a table is picked, and the last page says that a password change's new password
  comes from each account's data, not from an RPA Secret Variables credential.
- **A desktop bot, through RPA Control or direct.** With **RPA Control** picked on **Import steps** in its slot "only
  passed on to the workflow file" (`setup --control` picks it), each desktop **Run steps** of the workflow file goes
  **Through RPA Control** to **A Pool**, with that credential and no RPA Desktop Runner. The pool is **Options → Pool
  Name for the Workflow File** (`setup --control-pool`); left empty, **Pool Name** is yours to fill in on **Run
  steps**, and the note there says so. The work queue nodes of the file do not get it: they read the **RPA Queue**
  credential (node version 2.1), which you pick on them, and **Set once** lists them. **Wait for a Free
  Machine (Seconds)** is 300 to start ([Through RPA Control](operations.md#through-rpa-control)). Without RPA Control
  there, the workflow file runs desktop steps the direct way: **Desktop Connection** is left at **Direct**, its
  default, and **Run steps** gets the **RPA Desktop Runner** picked on **Import steps**, or names `RPA Desktop Runner`
  for you to pick. For workflows that use a
  direct runner already, `npx n8n-nodes-rpa machines migrate` switches them to **One Machine** by name
  ([Moving from a direct runner](operations.md#moving-from-a-direct-runner)).
- **Review and approve** shows each step list: what it opens, whether it signs in, forms it submits, files it returns,
  what the replay proved, the steps it left out, and the numbered steps. For desktop steps it asks "Which of these steps
  save, send or submit?". The boxes are the rule's candidates and the steps the steps given mark as writes (on the
  change path, the stored row's marks). A new bot's ticks start from the rule (every candidate but a key pressed in a
  secret field); a bot changed, signed again or uploaded again under its name starts from its approved version's own
  marks, ticked boxes and typed numbers alike, only when **Sign steps**' check says that version's signature fits this
  form, and the page says so. When it does not fit or could not be checked, the stored row's marks are not ticked (it
  may have been edited in the table): the rule, an empty numbers box, a sentence saying why, and the marked steps listed
  unticked with `Step 7 is marked as a write in the steps given, which this page cannot check: it starts unticked, so
  tick it again if it saves, sends or submits.` A step that differs from the
  approved one always falls back to the rule, a value changed on the values page included; when that moves its tick
  or number, the page names the step (`Step 6 changed since the approved version, so whether it may save or send
  starts from the rule: check it.`). For browser steps it lists the requests the test run blocked
  (`Step 7 sends POST portal.example.com/export.asp`) to tick under **Requests to allow**, and takes **Other requests
  to allow** and **Steps that run only when a variable is true** as lines (`10 POST portal.example.com/path`,
  `9-14 exportSales`). Ticks and lines start empty, or from the approved version under the same rule as the desktop
  marks. What the stored version had that does not start filled in is named above the boxes, as the boxes take it
  (`Not filled in from the approved version, because their steps changed: optional group 2-3 exportSales.`, or, when
  its signature does not fit, `Not filled in: the stored version had these, but its signature does not fit this form,
  so they are not taken from it: …`), so a group or request is not dropped without a word; the last page says what was signed (`Optional groups: …`, `Allowed requests: …`)
  ([Steps](steps.md#allowed-requests)). The
  page has **AI Repair** (ticked to start: a chat model may propose changed steps, which run only after a person approves them) and **Pictures** (unticked to start: an AI repair may send screenshots of the app windows to the chat model, secrets covered; browser steps never send any) for each bot, signed with its steps by a key-pair key. The
  **Decision** is **Approve and sign** or **Reject**. Last on the page, a link opens each step list in the step
  editor (**Step editor**, a webhook of this workflow that answers with a static page: [Security](security.md)). On a
  new import of one step list, the page also has **Edited steps (JSON)** and a third decision, **Check the edited
  steps instead**: **Edited steps?** sends the box through **The steps as a file** and **The upload** to **Import
  steps** again, which checks and tries them and shows this page again; nothing is signed. Several step lists, or a
  change of an approved bot, are changed again on the import form instead, and the page says how. A page left
  unanswered for 10 minutes signs nothing. Once it is answered, **Versions now** reads the steps table again and **Still the next version?**
  checks that no row of a name on the page has that version or a higher one: another review page of the same bot,
  open at the same time, may have been answered first, or a repair of the data feed sent for approval by email. Then
  nothing is signed or rejected, and **Approved meanwhile** (titled Another version came first) says that another
  version was approved or rejected meanwhile, that it waits for its approver by email, or that it was approved by email
  but could not be signed (`failed`), and to start again. The check runs a moment before
  **Save signed steps** writes, not in one step with it (n8n has no transaction across nodes): two answers sent within
  that moment, well under a second, can still both be saved. A reader of `playwright_steps` then sees two rows of that
  name and version, the one saved last `active` and the other `superseded` (**Supersede older versions** takes only
  rows saved before its own), and both last pages said their version runs.
- The last page says `Approved and signed: <name> version <version> is now the version that runs under that name.`,
  or `Rejected: <name> version <version>. Nothing was signed.` An import of a new name is version 1. A file uploaded
  under a name used before gets the number after the highest any row of that name has (**Running versions** and
  **What it replaces** read the rows of that name, and of the step lists named after it, `<name>-1`, `<name>-2`). Under
  the name of an approved bot it replaces what runs: the review page says `version 5, replacing version 4`, the
  part of each step list that has a running version says how it differs from that version (**Compared with the
  running version**, the change path's comparison, for each list: `<name>: changed from the approved version 4: step
  6: typed value "2026-09-15" → "2026-09-30".`, or `unchanged`, or that it could not be compared; a new list says nothing; which desktop steps are writes is
  chosen again on the review page, so that mark is not compared, and the line says so), and
  the last page `Approved and signed: <name> version 5 is now the version that runs, replacing version 4.` or
  `Rejected: <name> version 5. Nothing was signed. Version 4 keeps running.` After a change or a re-sign it is titled
  Signed again, Changed or Nothing changed, and says `Signed again: <name> version N, unchanged.`, `Changed: <name>
  version N is now the version that runs, replacing version M.`, or `Nothing changed: <name> version M keeps
  running.` Desktop steps signed again with other write ticks say which were added or removed against version M
  (`steps unchanged; write marks changed from version M: added step 9 (Click Post)`), read only from a version whose
  signature fits Sign steps (its first run, the check); otherwise `steps unchanged`. Before the ticks are answered,
  the review page's line says that the steps are unchanged and that the write marks are what is ticked below.
  Browser steps that never sign in say that they are signed for the Site Login all the same. When Sign steps signed a step list, it
  also downloads the workflow that runs the bot. After an approval (not on the change page), a step list that types a
  secret adds what to copy into an RPA Secret Variables credential: each variable's name as the steps use it, and May
  Be Typed Into (the app's file name for desktop steps, the start site's host for browser steps). The page never asks
  for the value. The workflow file's notes carry the same block. When nothing was signed (rejected, or Sign steps
  refused), it neither gives the file nor says it does.
- In another n8n, or once a credential the workflow file picks is deleted, n8n picks the only credential of the same
  name if there is one: otherwise pick it on the node again.
- **Add the login page** shows when the sign-in stopped at an address the Site Login does not list. Add it under
  **Pages Where the Password May Be Typed**, then choose **Import again**.
- **Import a bot** opens with n8n's sign-in (**Authentication**: n8n User Auth, with **Require Workflow Execute
  Permission** on): only n8n users who may run this workflow can start an import. Each page of the form gives the n8n
  user who submitted it, and **Sign steps** takes the one who submitted **Review and approve** as the approver
  (**Approver**: who signed in to n8n on the approval form). That person must be on the **Approver Allowlist**.
- For approvers with no n8n account, set **Authentication** to **Basic Auth** and pick a Basic Auth credential. **Sign
  steps** then takes **Approved By**: empty, it records the one address on the allowlist. With more than one address
  on the allowlist, Sign steps refuses every approval, and the last page says to keep one address there. With Basic Auth, the pages
  after the first are not behind the password: anyone who has a page's address can open and submit it.
- **Notify approvers** mails the addresses on the **Approver Allowlist** after each signed version: the bot's name,
  the version, who approved it and that it was approved on the form. It comes turned off: pick an SMTP credential on
  it and turn it on ([Agents and the n8n MCP](security.md#agents-and-the-n8n-mcp)).
- Sign Steps signs only at the form's production address, never in a test run (the form's test address, **Execute
  workflow**).
- Keep **Authentication** on: an anonymous form could start logins with the attached Site Login and approve steps.
  The form's page stays open until the import ends. Behind a reverse proxy, set its read timeout above twice
  **Max Seconds** (for nginx, `proxy_read_timeout`). Do not submit the form again after a timeout: the first import
  still finishes, and its result is in **Executions**.

### Set it up by hand

The setup command, `n8n-nodes-rpa setup`, does this in one command ([desktop bot guide](../guides/desktop-bot.md#2-set-up-n8n-with-one-command)).
By hand:

1. Import `packages/n8n-nodes-rpa/templates/import-and-approve-a-bot.json` and follow its green **Set once** note.
2. **Import a bot** opens with your n8n sign-in: nothing to pick. For approvers with no n8n account, set its
   **Authentication** to **Basic Auth** and create a Basic Auth credential with a user name and password of your choice.
3. On **Sign steps**, create an **RPA Step Signing** credential with Key Type **Ed25519** and a private key, for
   example from `openssl genpkey -algorithm ed25519`, and an **RPA Step Verification** credential with its public key
   (`openssl pkey -pubout`), Use **This Instance**. Sign steps is the only node that holds RPA Step Signing.
4. In **Sign steps → Approver Allowlist**, replace `approver@example.com` with the n8n address of each person who may
   approve. With Basic Auth, type your own address once: it is recorded as the approver.
5. Browser bots only: pick **RPA Browser** on **Import steps**, and the same **RPA Site Login** on **Import steps** and
   **Sign steps** when the bot signs in.
6. On **Import steps**, pick that **RPA Step Verification**, and for desktop bots your **RPA Desktop Runner** or,
   through RPA Control, your **RPA Control** (then type its pool in **Options → Pool Name for the Workflow File**), in
   the slots marked "only passed on to the workflow file". The import never reads them. The workflow it hands over then
   has them picked. Left empty, you pick them on that workflow's **Run steps**. With RPA Control picked, the workflow's
   desktop **Run steps** go **Through RPA Control** and carry no RPA Desktop Runner.
7. Import `approved-steps.json`, set **Save successful production executions** to **Do not save** in its **⋯ →
   Settings** ([RPA: Approved steps](#rpa-approved-steps)), and publish it. On **Import steps**, add **Options → Approved Steps Workflow** and
   pick **RPA: Approved steps** from the list. The workflow the form hands over calls it for the approved steps. Left
   empty, you pick it in **Approved Steps Workflow** on that workflow's **Run steps**.
8. Click **Publish**. The form's address is the production URL on **Import a bot**.

## RPA example: Scheduled bot with self-repair

The self-healing data feed reads data from a site that has no API (sign-in, second factor, filters) on a schedule.
When the signed steps stop matching, the chat model repairs the run on the same browser session, a fresh browser
proves the repaired steps with no model, and **RPA: Approve by email** asks a person. The next run uses the new steps
with no model call.

- **Bot Name** on **Run steps** is the one place of the bot's name, typed (it takes no expression). **Get pending**,
  the run log and the alerts read it there.
- **Run steps** has **Steps From** set to **An Approved Bot**. Once per run it gets the newest `active` row of
  **Bot Name** from the workflow picked in **Approved Steps Workflow**, **RPA: Approved steps**, and runs it only once
  its approval checks out ([Steps from an approved bot](operations.md#steps-from-an-approved-bot)). Pick that workflow
  there and on **Get pending**. It runs with the Site Login, **ID Pattern (Regex)** `N26-\d{4}` and **Stated Total
  Pattern (Regex)** `Showing \d+-\d+ of (\d+)` (the sandbox's "Showing <first>-<last> of <total>" line). Change both
  for your site.
- **AI Repair** is on only when no unexpired `pending` row exists, so a waiting approval is not repaired again, and
  no `failed` row newer than the version in use: an approval that **RPA: Approve by email** could not sign, which a new
  repair would meet again. **Get pending** asks **RPA: Approved steps** for every version of the name, without its
  steps, and the version in use is the highest `active` one.
- **The first run.** With no active row, the model builds version 1 from the **Goal**, and the only output is the
  Repaired steps item, which goes to approval. Nothing reads the site's data until version 1 is approved. Each such run
  signs in and spends model tokens. While version 1 waits, runs stop with a configuration error that no version is
  approved yet.
- **Outputs**: Data goes to **Log run** and **Send data to destination** (a placeholder: replace it). Repaired Steps
  goes to **Approve steps**. The error output goes to **Alert on failure**, then **Log failed run** and **Write failed
  run row** (the run row, with the message and what to do), then **Stop and Error**, so a failed run shows as failed
  under **Executions**, with the message and what to do.
- **While steps wait for approval**, a failed run's message and its alert email name the version that waits and say
  to approve it from the approval email; AI Repair stays off until it is approved, rejected or expires. After a
  `failed` row, they say that the approved version could not be signed and that AI Repair stays off until that row is
  deleted (once the cause is fixed: the approver's email says it) or a newer version is approved.
- **A new site**: copy the feed and change **Bot Name**, the Site Login, the **Goal** and the **ID Pattern**. With another
  Site Login, copy **RPA: Approve by email** too, pick the new Site Login on its **Sign steps** and **Check the
  approved version**, and pick that copy on the feed's **Approve steps**.

## RPA: Approve by email

Called by the scheduled bot example, by the import form with `approval` set to `by email`, or by **RPA: Coding agent
access**'s `approve`. With several in a project (one per site), the setup command puts on the entry's **Send for
approval** the one the import form's **Approve steps** picks, else the one **Send for approval** names already, else the
one whose **Sign steps** signs for the entry's Site Login, else the only one; when several still fit, it picks none and
names them, and you pick one there and run the setup command again. It first refuses steps whose name and version
another row already holds (active, superseded or waiting) with other steps: **Version taken** stops the run, and nothing
is written or mailed. The same steps sent again as the same version reuse their row (every write finds its row by hash,
name and version, so the same steps as another version get a row of their own and leave the row of the version in use as
it is), and every write after **Mark pending** changes the row only while it is `pending`, so an approval never changes
a row another one made `active`; when they are already the `active` row of that version, **Version taken** answers `Not
sent for approval: these steps of <name> are already approved as version N, and they are the ones in use. Nothing
changed.` and the row stays `active`. While they still wait for the approver, a second approval of them is refused the
same way (`Not sent for approval: these steps of <name> already wait for the approver as version N. Wait for that
answer. Nothing was signed.`). A rejected,
expired or failed version may be proposed again, with other steps too, so every email subject and review page title
names the version with the first 8 characters of its steps hash, `version 3 (51d1d3ba)`. Then it writes a `pending` row
that expires after `approvalTimeoutHours` (72), then:
- **Browser steps**: a review email with the safety flags first, in red, then the steps the import left out, the steps
  as the review page words them (a description that says something else in grey, in red when it names another action or
  site), the evidence, the change list and the before and after screenshots. Then an approval email with the same steps
  (⚠ before such a description) and a **Review and decide** button, to a form with **Decision**, **AI Repair** and
  **Pictures**, as on the import form's review page. The steps show when the item carries them (an import's step
  lists do): Sign Steps builds them again and refuses to sign when they differ. The emails show every value as text,
  with look-alikes for `<`, `>` and `&`, and an invisible space in each address so that mail programs do not link it.
  The safety flags are the full list: every host, form submission, download and pop-up handler the steps have. A
  repair's item carries its steps too, so the emails list the whole repaired bot. A description the chat model wrote
  reads `(the AI describes it as: …)`, on the review page too. In the list of a repair's steps, a step the repair kept
  reads `(as approved in version 1: …)`: its description is the approved version's, and no record says who wrote it.
  The red mark is the same whoever wrote it. **What
  changed**: for a repair, **The approved version** reads the approved row (active or superseded, signed) of the version
  it started from, and **Check the approved version** (Sign Steps with **Check Only**, with the same RPA Step Signing
  and RPA Site Login as **Sign steps**) checks its signature as a run does. When it fits, the emails and the review page
  say what changed from it in the import review page's words (removed, added, moved, and each changed step with its old
  and new number). Under that, for each step the repair changed, added or removed, a line gives the step as it was in
  the approved version and a line as it is now, in the step list's words (`Step 7 was: …`, `Step 7 is now: …`). What a
  step was comes from **Check the approved version**, which words the steps of that row only when its signature fits,
  never from the item; what it is now is the step list Sign steps builds again. At most 10 steps get these lines, and a
  last line says how many more changed and to read every step; a step's words stop after 400 characters, with `…`. When
  the approved version's words are missing, a line says so instead. When no such row fits (none, or one edited in the
  table), they say the steps could not be compared with an approved version, so every step must be read, and show the
  change list the repair reports about itself. The change list compares the steps themselves, not their intents, so a
  step that clicks another element is listed even when its intent reads the same. For an import, where every entry is
  a step added, the emails leave it out: it would repeat the steps.
  Sign Steps builds the steps and that list again and refuses to sign when they differ; it never reads the stored row
  the emails compare with. By email no optional group and no allowed request is signed. So steps that need a request
  allowed are not sent for approval: an import's test run stopped in them at a request they send (partly replayed), or
  blocked one or more requests they send (a background save, for example), which approved by email would stop at that
  request on every run. **Partly replayed?** (an If) sends such steps to **Record refusal**, which marks the row
  `rejected`; **Email refusal** tells the approver why, and the run stops with `Not sent for approval: … Approve it on
  the import form, where the requests it needs can be ticked. Nothing was signed.`
  The import form and RPA: Coding agent access do not send such steps: they say to approve them on the import form.
- **Desktop steps**: one email, `Approve desktop steps version <version> (<hash>) for <name>?`, with the numbered
  steps and a **Review and decide** button, to a form with **Decision**, **AI Repair**, **Pictures** and the candidate
  writes as tick boxes, none ticked to start.
  A desktop AI repair (version N+1 of N, with its proof) is reviewed whole, as an import is, and the email adds: the
  proof's evidence line, as the run reported it; what changed from version N, only when **The approved version** finds
  its row, that row is the active one (**The active version**) and **Check the approved version** says its signature
  fits (otherwise that it could not be compared), with the same lines for each step it changed, added or removed as it
  was in version N and as it is now, in the order of the steps now (the words of the details of every step, the same
  10 steps and 400 characters at most), on the review page too; and, on each step, whether the proof ran it, only
  found it, or did not reach it. With that comparison, what changed comes from it alone: each step says whether it is
  as approved in version N, changed from version N or not in version N, the evidence line keeps the proof and says to
  check every step and mark its writes, without the run's own list of the steps it retargeted and added, and a line
  warns when the steps that list names are not the steps the comparison finds changed or added (a step taken out is not
  part of that check: the run cannot report it, the comparison shows it). Without it, each step says whether the repair retargeted or added it, as the run reported it,
  and the evidence line says that the run does not report steps taken out, so every step must be read. The steps the
  repair did not change start ticked as
  version N marked them (a candidate write as a tick, another write by its number), only from that row; when version N
  is no longer the one in use, a line says so and none starts ticked. Writes are always ticked again: Sign Steps signs
  only the ticked ones. A desktop AI repair that is not a higher version than the active one is not sent for approval:
  **Record refusal** marks the request `rejected`, **Email refusal** tells the approver, and **Not a higher version**
  stops the run with why.
- Approve: **Versions in use now** reads the name's `active` rows again. A repair (browser or desktop) whose version is
  no longer higher than the version in use, because a higher one was approved meanwhile (on the import form, for
  example), would never run: it is not signed, **Record failure** marks its row `failed` and **Email not signed** tells
  the approver. Otherwise **Sign steps** signs, the row becomes `active`, older `active` rows of the name become
  `superseded`, and **Email signed steps** tells the approver, for every signed version, the bot's name, the version,
  who approved it and that it was approved by email. Its subject, like the subject of **Email not signed**, names the
  short hash the request's subject named; when ticking writes changed the hash of the steps signed, the email names
  both. Reject: `rejected`. No answer in time: `expired`.
- A signature **Sign steps** refuses after Approve is not a rejection: the approver not on its **Approver Allowlist**
  (when **Settings → approver** changed and the allowlist did not), a missing credential, steps changed after review.
  **Record failure** marks the row `failed`, and **Email not signed** tells the approver `could not be signed:` and
  Sign steps' reason; when the approver is not on the allowlist, it says to type **Settings → approver** in **Sign
  steps → Approver Allowlist**. While a `failed` row is newer than the version in use, the data feed does not repair
  that name again. Once the cause is fixed, delete the row (or send the same steps again as that version: they reuse
  it).
- Rejected Repaired steps can come back unchanged if the next repair produces the same steps as the same version. They
  reuse their row.
- Approval links need a real desktop browser: n8n ignores clicks from link scanners. The compose stack's Mailpit keeps
  its mail in the `mailpit_data` volume, across a restart or an upgrade (`docker compose down -v` deletes it). If an
  approval email is lost, wait for `expiresAt`, or delete the `pending` row.

### Re-sign approvals

Two kinds of approval in the steps table do not run as they are, and the form **Re-sign approvals** (n8n sign-in)
signs both again with the key pair of RPA Step Signing:

- Bots approved with an HMAC key (RPA 0.2). They run only while RPA Step Verification holds that key as its **Legacy
  HMAC Key**, and until the instance policy's `acceptHmacUntil`.
- Bots approved on another n8n instance with the same key pair as the RPA Step Signing of **Re-sign**. A key-pair
  approval names the instance it was made on, and a run on another instance refuses it. That happens after n8n is
  rebuilt on a new database without `N8N_INSTANCE_ID` ([Backup and restore](backup-and-restore.md#rebuilt-on-a-new-database)),
  or when the rows are brought over from another n8n with the same key pair. The same key pair is a requirement: an
  approval made with any other key, even one this instance trusts, is never re-signed, because re-signing changes only
  the instance an approval is bound to, never the key that made it. Approve such steps again.

1. An address that carries values for the form's fields is refused first (**Plain address?**), as on the import
   form. Then **Steps table** creates `playwright_steps` when it is missing, **Active approvals** reads its every
   `active` row, and **Check approvals** (Sign Steps with **Check Only**) checks each as a run does.
2. The next page lists, in two groups, the rows with an HMAC signature that verify, and the key-pair rows made on
   another instance with the key pair of the RPA Step Signing on **Check approvals**, that verify with its public key
   in RPA Step Verification for their steps, name and version, are not expired and not in **Revoked Versions** (name,
   version, approver, and approval time when the row has one). It asks once: **Re-sign these approvals** or **Change
   nothing**. Rows signed for another RPA Site Login on this instance, or with another key, are not listed: re-sign a 0.2 one on the copy of this workflow that has that Site Login. A
   bot with more than one `active` row is not listed, and the page names it: keep one active row of it, then open the
   page again.
3. **Re-sign** (Sign Steps with **Re-Sign an Approval**) checks each row again and signs it with the key pair:
   - a 0.2 row: the same steps, name, version and approver, marked `migratedFrom: "pw-steps/2"`, with AI Repair
     allowed and Pictures not, whatever the node's AI Repair and Pictures say (a 0.2 approval bound neither; only a
     fresh approval grants pictures);
   - a row made on another instance, only when its approval was made with the key pair of **Re-sign**'s RPA Step
     Signing and its steps pass the RPA Site Login of **Re-sign** (the sites it may open): the same steps, name, version, approver and AI choices, bound to this instance and that Site Login, with
     an expiry no later than the one it had (nor than today plus the policy's `maxApprovalDays`), and `rebound`, which
     names the key, approver, time, Site Login and instance of the approval it came from. A row whose steps that Site
     Login does not allow is refused, with the reason, on the last page.

   **Save re-signed** writes only the new `signature` into that row while it is still `active`: its steps, approver
   and approval time stay byte for byte as they were.
4. The last page names what was re-signed and who confirmed it, and each row that was not, with the reason. If saving
   fails, **Not saved** gives n8n's reason, and those rows keep their approval as it was.

Who confirmed a re-signing is shown on the last page and is not stored in the row. The signed statement of a 0.2 row
carries `migratedFrom: "pw-steps/2"`, the original approver and the time of the re-signing; the row keeps the original
approval time. Each re-signing is an audit event: `bot.sign` for a 0.2 row, `bot.rebind` for one made on another
instance ([Audit events](audit-events.md)).

**Re-signing carries the trust of the 0.2 key over: whoever held that HMAC key could have made any of the listed
approvals, with any approver's name.** Read the list. Approve again from the steps whatever you do not recognise
instead of re-signing it: choose **Change nothing**, add it to **Revoked Versions** in RPA Step Verification (it stops
running and is no longer listed), have its steps approved again, and open the page again. The same holds for a row
made on another instance: re-signing trusts the private key that signed it, wherever that key was used.

On **Check approvals** and **Re-sign**, pick the same RPA Step Signing (Key Type Ed25519), RPA Step Verification (its
public key, and for 0.2 approvals the 0.2 key in its Legacy HMAC Key) and the RPA Site Login of **Sign steps**, and
type who may confirm in **Re-sign → Approver Allowlist**. **Check approvals** signs nothing and uses only the public key
fingerprint of its RPA Step Signing, to list a row made on another instance only when that key pair made it; without RPA Step
Signing there it lists none.

**While the Legacy HMAC Key stays in RPA Step Verification, whoever holds that key can still approve steps. Removing it after re-signing ends that.** Remove it once every 0.2 approval is re-signed. Until then, an earlier `acceptHmacUntil` in the instance
policy, or **Revoked Versions**, limits what it can approve.

## RPA: One-time sign-in code

The RPA node starts it when the site asks for a one-time code, with `{ requestedAt, account }` (`account` is the
Site Login's user name). It returns one item with `code`. **Settings**:

| Field | Default | Meaning |
|---|---|---|
| `source` | `email` | `email`, `app` or `typed`. It may be an expression on `$json.account`, for a source per account |
| `sender` | empty | Email, required: the address the site's code mail comes from, or a few separated by commas. Each is compared whole with the mail's sender address, without case |
| `subjectHas` | `code` | Email: keep only mail whose subject has this text (empty: any) |
| `codePattern` | `\b(\d{6})\b` | Email: the code in the subject or text. With a group, the group is the code |
| `mailFor` | the account | Email: what ties a code mail to this login: the address the mail goes to, or a text its subject or body holds as a whole word, such as the user name. Empty: any mail from `sender` fits |
| `appEntry` | the account | App: the entry to copy in the authenticator app |
| `clockSkewSeconds` | 5 | Mail and typed codes count from the request, less this many seconds: room for a mail server whose clock is a little behind n8n's |
| `giveUpSeconds` | 100 | It stops with a message after this long, before the RPA node's **Code Timeout** (120) |

- **Email**: **Read new mail** is n8n's Microsoft Outlook node, **Get Many** messages since the request. It comes
  turned off, so that the workflow publishes without a mail account. Pick yours and turn it on. On Gmail, put Gmail's
  **Get Many** messages in its place. **Find the code in the mail** reads both, and an HTTP Request to a mail API whose
  answer lists the mails under `messages` or `value`. It takes the sender's address itself (Outlook's
  `from.emailAddress.address`, Gmail's `from.value`, or the address in a From line's `<…>`), never the display name.
  With `sender` empty it stops and says so. It reads again every 5 seconds.
- **Which mail is this login's**: a mail counts only when all of these hold:
  - it came after the RPA node asked for the code (`requestedAt`, the moment the run made the site send it), less
    `clockSkewSeconds`. A late mail of an earlier sign-in is left alone;
  - it comes from `sender`, its subject has `subjectHas`, and it holds a code;
  - it is for this login (`mailFor`): one of its recipients is that address, or its subject or body holds that text as
    a whole word, compared without case and in Unicode's composed form (`summit-ops` counts in "Hello summit-ops,",
    not in `summit-ops2` or `summit-ops@example.com`; `jo` does not count in "joão"). A mail that names another login
    counts for that login too: when user names are short or common words (`ops`, `admin`), set `mailFor` to the address
    the mail goes to instead;
  - its code was not taken before. A mail whose code was returned is remembered by its id in this workflow's static
    data for 7 days, so neither the retry of the same sign-in nor the next login takes it again.

  When two or more mails count in the same read of the mailbox and hold different codes, it takes none and stops:
  `Several code mails arrived for this sign-in (2, different codes), so none was used.` The RPA node's run then fails
  `auth_blocked` with that sentence, and no code is typed. The same code in two mails counts once. Only the mails of one
  read are compared: when a second mail arrives a moment after the first was taken, the first is used. If the site
  refuses that code, the RPA node asks once for a new one, never types the refused code again, and after a second
  refusal stops and opens the login breaker for that account. It does not delete or mark the mail in your mailbox; to do
  that too, add a node after **Return the mail code** that deletes the mail or moves it to another folder.
- **One mailbox for many logins** (a shared mailbox, or several accounts whose code mails go to one place): keep
  `mailFor` on the account when the site's mail names the user. When each login's mail goes to an address of its own,
  set `mailFor` to that address, as an expression on the account like the one for `appEntry`. When the mails do not
  say which login they are for at all, empty `mailFor`: then only the time and the rules above tell the mails apart,
  so let the logins that share the mailbox sign in one after another (the RPA node runs its items one after another),
  never in two workflows at the same time.
- **Testing with Mailpit**: in the compose stack, Mailpit is the test mailbox. Put an **HTTP Request** node in place of
  **Read new mail**: Method GET, URL `http://mailpit:8025/api/v1/messages`. Its answer lists the mails under
  `messages`, with their `To` addresses and ids. The sample site sends its code mails there
  ([Codes by email on the sample site](../guides/many-accounts.md#codes-by-email-on-the-sample-site)).
- **App**: **Read the code from the app** runs the approved desktop steps named in its **Bot Name**
  (`authenticator-code`) on the RPA Desktop Runner, with `entryName` set to `appEntry`. The sample
  `docs/samples/authenticator-code.steps.json` waits for the app's window, types the entry into Search, clicks its Copy
  button and reads the clipboard. Change the window title and the control names to your app's, then upload it on your
  import form and approve it under that name. The runner's policy needs the app and `clipboardRead`. Its **Steps From**
  is **An Approved Bot**: it gets the approved version itself from the workflow in **Approved Steps Workflow**, **RPA:
  Approved steps**, which the setup command makes. Pick it there from the list, whatever the source: n8n checks every
  node before it publishes, also one the source does not use.
- **Typed**: the **Type a code** form (n8n sign-in, for people who may run this workflow) keeps a code in the
  `rpa_typed_codes` Data Table (`code`, `account`). The code request takes the newest code typed since the request,
  for its account or for none, removes it, and returns it. It looks again every 5 seconds.
- It has no Wait node: in a workflow the RPA node starts, a Wait would pause the bot's run, and the node would get no
  code. Its file says not to save successful executions, but n8n's import from file does not keep a workflow's
  settings: set **Save successful production executions** to **Do not save** in its **⋯ → Settings**. While you set
  it up, you may turn saving on to see each step's data, and off again once it works: the codes are in that data.

## RPA: Approved steps

The one way a workflow reads what was approved. The workflow the import form hands over, the scheduled bot example,
the patterns the coding agent builds from, **RPA: Coding agent access** and **RPA: One-time sign-in code** call it
(an **Execute Workflow** node, by its id) instead of reading `playwright_steps` themselves. It reads `playwright_steps`
of its own project, where the import form and **RPA: Approve by email** write it. A workflow that finds the table by
name reads the table of its own project, so a bot in another project than the approvals would find none of them; one
that calls this workflow gets the approvals' rows. Only the import form, **RPA: Approve by email**, this workflow and
**RPA: Operations** use `playwright_steps` directly.

It only reads: it makes no table and writes nothing. Before the first approval it returns no row. It takes `name`, the
bot's name, and `want`, and returns one item per row, with no more than that caller needs:

| `want` | Rows | Fields |
|---|---|---|
| `active` | the newest `active` row of the name, or none | `name`, `version`, `steps`, `signature`, `approvedBy`: what **Run Steps** checks and runs. The signature covers the approver, so the check needs `approvedBy` |
| `pending` | the rows of the name waiting for a decision or that failed to sign (not `active`, `superseded`, `rejected` or `expired`) | `name`, `version`, `status`, `expiresAt`, `hash`: what turns AI Repair off |
| `versions` | every row of the name | `name`, `version`, `status`, `expiresAt`: the next version and an open approval, no steps |
| `status` | the same | the same, and on the newest `active` row also `steps`, `signature` and `approvedBy`, which the agent entry checks |
| `list` | every row of every name | `name`, `version`, `status`, `expiresAt`, no steps |

Any other `want` returns no row. The setup command makes it in its project when the project has none, publishes it,
and brings it up to date after an upgrade as it does the other shipped workflows (asking first when it was changed in
n8n). It picks it where it is called: on the import form's **Import steps** (**Options → Approved
Steps Workflow**, which the workflow the form hands over calls), and on **RPA: Coding agent access**: its three reads
and its **Import for approval**. Every Import Steps node it sets up that writes a bot names it, so no bot is handed
over with its call unpicked; one you picked there yourself stays.
On **RPA: One-time sign-in code**, the scheduled bot example and a pattern, you pick it from the list.

**It saves no successful execution.** Each one would hold the approved steps it returned, one more for every run of
every bot. Failed executions are still saved. The setup command makes it with this setting. n8n's import from file
does not keep a workflow's settings: on one you import by hand, set **Save successful production executions** to
**Do not save** in its **⋯ → Settings**.

**Who may call it.** It ships with **This workflow can be called by: workflows in the same project**. A bot in
another project is let in by its id: in its **⋯ → Settings**, choose the workflows in a list and add the id of every
workflow that calls it, those of its own project too: n8n then lets in only the workflows on the list.
`npx n8n-nodes-rpa setup --profile enterprise` puts the agent entry on the list, and `npx n8n-nodes-rpa check layout
--fix` each other workflow that calls it, after you read the list. The setup command keeps the setting a person chose.
No command of this package chooses **any workflow**: on an n8n several teams share, that lets every workflow of every
user read every bot's steps and who approved them ([Security](security.md#who-may-read-approved-steps)).

**After an upgrade from 0.2.** A workflow the import form handed over before keeps reading
`playwright_steps` itself. In one project, which is where the setup command puts everything, that is the same table,
so it keeps working as it is. Hand the bot over again (or pick **RPA: Approved steps** in **Approved Steps Workflow**
on the **Run steps** of a copy of the new workflow) before you move it to another project.

## RPA: Operations

One workflow with three parts and one alert node, **Send alert**, a mail. To alert in Slack, Microsoft Teams, PagerDuty
or through a webhook instead, replace **Send alert** with that node and have it send the item's `subject` and `text`.

**Set it up** with `npx n8n-nodes-rpa setup --alerts <address>` (with `--url`, and the API key or n8n's command line,
as for the rest of setup). It asks nothing. It makes the workflow in your project, or finds it there, sets the address
on **Send alert**, and publishes it. On a workflow that is there it changes only the address and fills an empty
credential slot, so what you changed (`retentionDays`, `poolsThatFollowDemand`, a replaced **Send alert**) stays. It
makes no credential: **Send alert** gets the SMTP account the mail nodes of **RPA: Approve by email** use (one your
project owns), **List review items** gets your project's RPA Queue credential when the project has exactly one,
**List machines** gets your project's RPA Control credential when the project has exactly one, and **List review
items (RPA Control)** gets the credential of **List machines**. Without an SMTP account the workflow is there with the
address but not published, and the command says to pick one (exit code 2). Without RPA Queue or RPA Control, the
checks that read it are off and the command says so. By hand: import the file, fill those four slots and the address, set **Save successful production
executions** to **Do not save** in its **⋯ → Settings** (n8n's import from file does not keep a workflow's settings),
and publish it.

It reads `playwright_steps` and `playwright_runs`, deletes rows of both, and calls three lists: RPA Control's machine
list through **List machines**, RPA Queue's review list through **List review items**, and RPA Control's review list
through **List review items (RPA Control)**. Each client key lists only the machines of its own pools or the items of
its own queues, which for RPA Control are the queues it made on 0.3.0. It uses no n8n API and no other credential. It
does not save successful executions: a check every 5 minutes would fill n8n's database with the steps
table. Its state lives in the workflow's static data, which n8n keeps between production runs (not between runs by
hand in the editor).

- **Every day** (at 3:00, n8n's time zone), the retention pass. **Retention days** holds `retentionDays`, 90 by
  default: a whole number from 1 to 3650, or **Cutoff** stops the pass before anything is deleted. **Delete old runs**
  deletes every `playwright_runs` row made before the cutoff. **Step rows to delete** picks the `playwright_steps` rows
  last changed before the cutoff that are `rejected`, or `superseded` below the highest approved (`active` or
  `superseded`) version of their name, and **Delete step rows** deletes them one by one, by id, never a row that is
  `active`. It never deletes an `active`, `pending`, `failed` or `expired` row, or the highest approved version of a
  name. **Retention done** gives the counts (`runRowsDeleted`, `stepRowsDeleted`) and keeps the last 30 passes in the
  static data (`retention`). A `superseded` or `rejected` row is also the table's record of who approved or rejected
  that version (`approvedBy`, `approvedAt`). Once the pass deletes it, that record is only in your audit receiver, as
  the events `bot.approve` and `bot.reject` (and `bot.sign` for a re-signed 0.2 approval, `bot.rebind` for one re-signed from another instance), whose `actor` names the
  approver, and only when the instance policy has `audit` ([Audit events](audit-events.md)). An instance without
  `audit` that must keep that record longer raises `retentionDays`.
- **Every 5 minutes**, the check. Each state is mailed once when it begins and once when it ends, in one mail per check
  that lists what began and what ended (at most 50 lines each). The states: a machine that is `active` and not online
  for over 5 minutes; a machine on an older version than this package; an enrollment waiting for approval in RPA
  Control (`pending`); a pool whose machines report different runner policy hashes (the mail names the machines that
  hold another policy than most); a bot whose newest `active` row has a lower version than its highest approved version
  (as when someone set an older version active in the table, see [Security](security.md)). A pool whose machines are
  powered off on purpose, such as by your own tool that turns machines off when they are idle and on when runs wait,
  goes in **Pools that follow demand**: `poolsThatFollowDemand` holds pool names separated by commas (empty by
  default), compared without ASCII case, as RPA Control compares them. A machine of such a pool is not a state when it
  is offline: nothing is mailed when it goes offline or comes back, and an offline state that is open when its pool is
  added closes without a mail. Every other check stays for those machines. A pool taken off the list is watched again
  from the next check. When **List machines** cannot read RPA Control, that is one state of its own, and the machine
  states stay as they were until it reads it again; without an RPA Control credential the machine checks are off and
  send nothing. A machine that holds a cloned disk is not in the machine list: RPA Control refuses its second
  connection and writes the audit event `machine.duplicate`, marked `alert: true`, for your audit receiver to alert on
  ([Audit events](audit-events.md)).
- **A work queue item in review**, in the same check and the same mail: an item a person must decide, because its bot
  reported a system failure after a write may have gone out (`submitted`), its workflow deferred it as often as it
  allows and gave up (`deferred`), or its lock ran out before its bot reported a result (`lock_expired`). **List review
  items** reads the items in review in RPA Queue, of the queues the RPA Queue credential's client key names. **List
  review items (RPA Control)** reads those of the queues RPA Control made on 0.3.0, which the RPA Control credential's
  key names. A key made since then names no queue there, so it reads none. Each reads the oldest 100
  ([List Review Items](operations.md#list-review-items)). Each item is mailed once, when it shows up, with its queue
  and service, id, reference, attempt and reason, and the two ways to decide it: the console's **Queues** page, or
  `control item resolve <id> --to new|done|failed`. For `submitted`, the line says that `new` may make the write twice.
  For `deferred`, it says how many times the item was deferred, that nothing ran on its last try, and that there is
  nothing to check before `new` runs it again. A reason the mail does not know is named as the service gives it.
  Nothing is mailed when it leaves review. When more than 100 are in review, the mail says how many, and the others are
  mailed as the oldest are decided. An item whose claimer reports late, after it went to review, can leave the oldest
  100 and is mailed once more, with its new reason, when it comes back. When a review list cannot read its service,
  that is one state of its own, and no item of that list is mailed until it reads it again. Without its credential, a
  review list is off and sends nothing. RPA Queue and RPA Control also write `queue.item.review`, marked
  `alert: true`, for your audit receiver ([Audit events](audit-events.md)).
- **When a bot workflow fails**: an Error Trigger. Set **RPA: Operations** as the **Error Workflow** of each bot
  workflow (its **⋯ → Settings**). The mail names the workflow, the execution and its address, the node it stopped at
  (**Stop and Error** in a workflow the import form or a pattern gave you: it ends there after logging the run),
  and the RPA node's error code (such as `script_untrusted`); never the error message, which can hold a page's text or
  a typed value. When a desktop run stopped the workflow, the mail adds that no
  [failure evidence](errors.md#failure-evidence-of-a-desktop-run) was kept and how to keep it; it never attaches
  or quotes evidence. At most one mail an hour per workflow: the next one says how many failures were not mailed. A
  failed pass or check of **RPA: Operations** itself is mailed the same way: when a workflow holds an Error Trigger and
  has no **Error Workflow** set, n8n runs it as its own error workflow after a failed production run (n8n 2.45.3 and
  2.49.9 do). It does not for a run by hand, and not again when that error run fails, such as when the mail
  cannot be sent.

A mail holds machine, pool, bot and work queue names, versions, times, counts, and the ids and references of work queue
items: never a key, a token, a policy, an error message, a typed value, a step or an item's payload or result.

**From 0.3.0.** On 0.3.0, **List review items** read RPA Control. Now it reads RPA Queue (node version 2.1), and
**List review items (RPA Control)** (node version 2) keeps reading the queues RPA Control made on 0.3.0, so their items
in review are still mailed. The setup command, `--alerts` too, brings a copy of 0.3.0 that nobody changed up to this
version, and moves the RPA Control credential of **List review items** to **List review items (RPA Control)**.
`setup --alerts <address>` then also picks your project's RPA Queue credential on **List review items** when it has
exactly one. Otherwise pick it there. A copy somebody changed is updated only when you answer yes at a terminal. Kept
as it is, it mails the items in review in RPA Control only.

## Data Tables

`playwright_steps` holds the step lists. Rows are added, and only their status changes.

| Column | Type | Meaning |
|---|---|---|
| `name` | string | The step list's name |
| `version` | number | Its version. Run Steps checks it as Expected Version |
| `steps` | string | The steps as JSON (empty for a rejected row) |
| `hash` | string | SHA-256 of the steps: ties the approval to what was shown |
| `signature` | string | The approval: a key-pair approval (`pw3.`…) that RPA Step Verification's public keys check, or a 0.2 HMAC approval ([Signing and approval](security.md#signing-and-approval)) |
| `approvedBy` | string | Who decided: the n8n user who approved on the form, or the address on the Approver Allowlist |
| `approvedAt` | string | When (ISO 8601) |
| `status` | string | `pending`, `active`, `superseded`, `rejected`, `expired` or `failed` (approved by email, not signed) |
| `expiresAt` | string | When a `pending` row stops blocking a new repair |

`playwright_runs` gets one row per run of the data feed, and of every workflow the import form hands over. A table
made now has its columns in this order, the ones a person reads first.

| Column | Type | Meaning |
|---|---|---|
| `name` | string | The step list's name |
| `code` | string | Error code, empty on success and on a run whose desktop repair stopped before a step that writes (the `desktop-bot-with-repair` pattern: its `message` says the work was not done) |
| `message` | string | What failed, as Run Steps' error item says it (masked as the node masks it), cut to 1,000 characters. Empty on success |
| `guidance` | string | What to do about it: the same text as the node error's description. Empty on success |
| `file` | string | The name of the file the run returned, empty when none |
| `account` | string | The user name of the RPA Site Login on the RPA node, empty without one: the account the run signs in as, and whose failed logins stop its runs (`locked_out`). Filled also when the run stopped before the site or before a sign-in, so a failed run of one of many accounts says which. Never the password |
| `lane` | string | `script` (signed steps) or `agent` (a repair or a first run) |
| `version` | number | The version used, 0 (the data feed) or empty when none |
| `hash` | string | Hash of those steps: the same as the `hash` of their row in `playwright_steps` |
| `confirmed` | boolean | The row count matched the total the page states |
| `rowCount` | number | Rows returned |
| `durationMs` | number | Run time |
| `llmTokens` | number | Model tokens used |
| `executionId` | string | The n8n execution |

In the workflow the import form hands over, a value that was not counted is left empty: `confirmed` and `rowCount`
when the steps read no rows (for example a run that returns a file), and `lane`, `durationMs` and `llmTokens` for a run
refused before it started (`locked_out`, `busy`).

The workflow the import form hands over writes the columns the table has, as **Create run log table** reports them;
when it reports none, it writes only the ten columns every table has (below). A `playwright_runs` made by an earlier
version keeps its columns, and a run never fails on it: the newer columns are left out of its rows. To have them, add
them to the table in n8n (**Data tables** → `playwright_runs` → add a column, with the name and type above), or delete
the table and its rows: the next run makes it again. Rows are written by column name, so a table made in the earlier
order (`name`, `lane`, `version`, …) gets its rows as before. The data feed writes a successful run's row with the ten
columns every table has (`name`, `lane`, `version`, `hash`, `confirmed`, `rowCount`, `durationMs`, `llmTokens`,
`code`, `executionId`), and a failed run's row with the columns the table has, as the handed-over workflow does. Model
calls are not a column: Run Steps' Data item and error item carry `llmCalls` beside `llmTokens`.

Nothing deletes a row but you and **RPA: Operations**. Without it, `playwright_runs` grows by one row per run, for
good: a bot every 5 minutes adds about 105,000 rows a year. `playwright_steps` grows by one row per version sent for
approval, with its steps and signature. n8n limits the size of all its Data Tables together
(`N8N_DATA_TABLES_MAX_SIZE_BYTES`, 200 MiB by default in n8n 2.45.3 and 2.49.9): once they reach it, n8n refuses every
insert, update and upsert into any Data Table ("Data table size limit exceeded"), so a run cannot write its row.
Deleting rows still works. **RPA: Operations** keeps 90 days by default ([RPA: Operations](#rpa-operations)).
