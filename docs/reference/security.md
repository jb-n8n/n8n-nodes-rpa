# Security reference

**For:** security reviewers and whoever runs the parts. **What:** what a run may do, what approval covers, where each
key and secret lives, and the risks the project accepts.

This page says what a run may do, what signing and approval cover, where secrets live, and the risks the project
accepts. It describes what the software does. It does not promise that nothing can go wrong: read it as the rules you
can check, and report a gap as [`SECURITY.md`](../../SECURITY.md) describes.

What AI repair sends to a chat model, when, and how to limit it: [What the node sends to an AI model](ai-data.md).

**Contents:** [Browser runs](#browser-runs) · [Settings you must type](#settings-you-must-type) ·
[Signing and approval](#signing-and-approval) · [Who may read approved steps](#who-may-read-approved-steps) ·
[Check your layout](#check-your-layout) · [Secret variables](#secret-variables) ·
[Secrets from an external secrets store](#secrets-from-an-external-secrets-store) ·
[Rotate the signing key](#rotate-the-signing-key) ·
[If the signing key is lost or changed](#if-the-signing-key-is-lost-or-changed) · [Desktop runs](#desktop-runs) ·
[Post-quantum cryptography](#post-quantum-cryptography) · [Accepted risks](#accepted-risks)

The parts, their boundaries and the main threats: [Threat model](threat-model.md). What to back up, and what a restore does: [Backup and restore](backup-and-restore.md).

## Browser runs

A run can do only what this table says. A POST you list in **Requests That Only Read** on the RPA Site Login is taken on trust: it passes without any check of what it sends (see [Sites that post to read](#sites-that-post-to-read)).

| Operation | Sites the browser may open | What it may send | Secrets |
|---|---|---|---|
| Screenshot, Get Page, Save as PDF, Extract Data, Download File | The URL's site plus **Also Allow These Sites**. Files for the page (images, styles, scripts) may come from any public site when **Also Allow These Sites** is empty and **Allow Private Network** is off. Otherwise only from the allowed sites. | Nothing. Only GET, HEAD and OPTIONS leave the browser. Blocked background writes are listed in `blockedRequests` and do not fail the run. A write that navigates the page fails `policy_violation`. | None. |
| Fill and Submit Form | The URL's site plus **Also Allow These Sites**. Files only from those sites. | At most 3 POST requests during the submit click, each to the URL's site or an allowed site. | The values you typed. Password fields are refused. |
| Run Steps, unsigned, no Site Login | The Start URL's site plus **Also Allow These Sites**. Files for the page may come from any public site when **Also Allow These Sites** is empty and **Allow Private Network** is off. | Nothing, unless the steps declare a `submit` to an allowed site and **Allow Unsigned Writes** is on. That form only while its own step runs, at most 3 times. | None. `signIn` needs a Site Login. |
| Run Steps, signed, no Site Login | As unsigned. | Only the `submit` and `download.via` targets the signed steps declare and the requests the approver allowed on a step (`allow`), on allowed sites, matched exactly (an allowed request by method, host and path; its query string is not checked), each only while its own step runs. Any other write fails `policy_violation`. | None. |
| Run Steps with a Site Login | Only the sites in the credential (**Sites the Browser May Open**, files from **Sites It May Load Files From**, frames from **Sites Allowed in Embedded Frames**). | Only the forms the steps declare that the credential lists (**Forms It May Submit**), and the requests the approver allowed on a step (`allow`), matched exactly (an allowed request by method, host and path; its query string is not checked), each only while its own step runs. An allowed request must be in **Forms It May Submit** too, unless the credential's **Approvers May Allow Requests** is on: then it passes on the credential's sites. POSTs listed in **Requests That Only Read** pass in every run and are listed in the approval evidence: what they send is not checked. Two more kinds of write pass at any moment of the run, outside any step's window and with no count limit: a POST to a page under **Pages Where the Password May Be Typed** (the **Login Page URL**'s page when that field is empty); and, except in AI repair, its proof and Import Steps, any request, writes included, that a sub-frame on a site under **Sites Allowed in Embedded Frames** sends to a site under that field. | The username, password and TOTP secret reach the page only through a `signIn` step on a page listed under **Pages Where the Password May Be Typed** (with `next`, both of its pages). |
| Sign Steps | No browser. | Nothing. | The Step Signing key signs. It does not appear in an output. |
| Import Steps | As Run Steps. | Nothing. A step document that submits a form, downloads through a form post, types a secret or sets a password is not run: it goes to approval as written. Other imported steps (a recording, a UiPath project) that submit a form or download through a form post are refused before the browser opens, and every write is blocked. A write from the steps' own sites is recorded (step, method, host, path) for the review page; one in the background lets the run go on. Rows and files from these runs are never delivered. | Values typed in the recording are never imported. The Site Login's secrets reach the page only through the imported `signIn` step. |

**What every browser run does.**
- It blocks a site on your own network (loopback, private, link-local, shared address space, and Azure's host address
  168.63.129.16) as a literal address, as a name that resolves to one, and on every redirect hop, unless **Allow
  Private Network** is on. The checks run in n8n's process ([n8n operator reference](operator.md#address-checks-run-in-n8n)).
  With a remote browser, a name whose answer changes can still lead the browser to such an address: see
  [Names a remote browser looks up](#names-a-remote-browser-looks-up).
- It allows only `http` and `https`, and refuses a URL with a user name or password in it.
- Pages cannot start shared workers or open WebRTC, WebSocketStream or WebTransport connections, so the engine sees
  every HTTP request a page makes. In Browser Server and CDP modes the address check after a response applies only to
  requests that get one.
- It masks every secret of the run (the Site Login's password and TOTP Secret, one-time codes, secret variables, the
  endpoint token, the signing key) in text outputs, errors, logs and traces, in its raw form and in the usual
  encodings. With one of these on the page, a `screenshot` or `pdf` step fails `policy_violation` (`the page shows a
  credential`).
- The Site Login's **user name** is not treated as a secret in the same way. In a run's errors, logs and traces it is masked
  only as a whole word with its own case (`ops` is masked in `Signed in as ops`, not in `Workshops` or `OPS`). In data
  a run returns (rows, `read` values, file names) it is masked the same way only when it is longer than 3 characters,
  so a short user name such as `ops` or `001` does not cut rows apart. A page that shows the user name (a "Signed in as"
  header) does not stop a `screenshot` or `pdf` step: a screenshot still paints over form fields and the user name's
  text, and a PDF shows the page as it is.
  Changed in 0.2.0: before, the user name was masked like the password, in any case and inside other words.
- It saves traces on failure with these removed: cookies, stored browser state and binaries; the Authorization header
  and every header or form field whose name holds token, apikey, api-key, api_key, secret, session, csrf, xsrf, auth,
  password, passwd, pwd or otp; the bodies of login pages and of every write, sent and received (an OAuth token answer
  is a write's); values of any type under JSON keys that hold token, secret, session, csrf, xsrf, apikey, api-key, api_key or
  password; and the values of URL parameters such as `token`, `code`, `sid` and `;jsessionid=`, also when the URL is
  escaped in a script. What stays: the values you type into forms, the pages and the answers to reads apart from the
  values above, and any secret under another name. Set **Debug Trace** to Never for sensitive forms. A trace larger
  than 32 MiB, as a file or as the text it keeps once unpacked, is not kept, and the failure says so in
  `details.traceNote`. Binary entries and the bodies removed above are never unpacked.
- Limits: 10,000 rows, screenshots 16,384 px tall and 50 MB, downloads 50 MB by default and 200 MB at most, 250 MB of
  files per item, 600 seconds per run. A limit that is hit fails `incomplete` and names the limit. More input items
  than **Max Items** (100 by default) fail the execution before anything runs (with **On Error** set to continue, each
  item gets a configuration error instead).

### Names a remote browser looks up

In Local Browser mode n8n looks up every listed name before the browser starts and hands the browser those addresses;
any other name does not resolve in the browser. In Browser Server and CDP modes the browser looks names up itself, and
n8n cannot hand it addresses: a Playwright server takes no browser arguments from its clients, and a CDP browser is
already running. There the engine checks n8n's own answer before each request and the address the browser reports
after each response. A name whose answer changes in between (DNS rebinding), or that the browser's DNS answers
differently, can lead the browser to an address on its own network:
- **Files and frames.** A request for a file or a frame from a page on a public address to a private address is
  refused by Chromium itself before it is sent (its Local Network Access checks). This holds in the Chromium that
  Playwright 1.63 installs, which the rpa-browser image runs. A CDP vendor's browser may run with these checks off.
- **Navigations.** A main-frame navigation or a pop-up to a listed site whose name now answers with a private address
  is not covered by those checks. The browser sends the GET to that address, on the listed site's port, and the run
  ends `policy_violation` when the response shows the address. A page of the same site may be able to read that
  response before the run ends.
- **Private pages.** When the page itself comes from a private address (a site **Allow Private Network** admits),
  Chromium does not check its requests to other private addresses; only the check after the response applies.
- **No response.** A request that gets no response (a closed port, a timeout) is never seen with an address, and does
  not end the run.

Pointing a listed site's name at a private address takes control of that site's DNS or of the browser's resolver; a
name that only the any-site file rule allows reaches the browser's network through files and frames, which the
browser refuses. To close what remains, limit the browser's network: let it reach only the sites runs visit, and never
cloud metadata (169.254.169.254, 168.63.129.16), n8n or other internal services. The Helm chart's network policy and
the ECS module's security groups limit the browser to the address ranges you list, and the chart always cuts the
metadata ranges out ([Kubernetes](../deploy/kubernetes.md), [Amazon ECS](../deploy/aws-ecs.md)). The compose stack has
no such limit: add one yourself, as with a vendor's browser.

### Sites that post to read

Some sites post on every screen, even to read: SAP GUI for HTML and Fiori are examples. List each such endpoint in
**Requests That Only Read** on the RPA Site Login, as `POST host/path`, one per line. A `*` matches letters, digits and `_ . ( ) = ~ -`
(and `%3D`, an encoded `=`) within one part of the path. It does not match `/`, `;`, `\` or another `%` code, so write
an SAP Gateway path such as `ZSRV;v=0002` out in full. Examples: `POST sap.example.com/sap*/bc/gui/sap/its/webgui` and
`POST sap.example.com/sap/opu/odata/sap/ZLINEITEMS_SRV/$batch`.

On SAP these endpoints also carry saves. The web GUI sends every action, Save and Post included, as a POST to the
same `…/its/webgui` URL, and Fiori saves through OData `$batch` change sets on the URL it reads through. Listing an
endpoint leaves no write protection for it, in every run. The real control is on the SAP side: give the RPA Site
Login an SAP user with display-only authorizations, and review every repair before you approve it. Name the exact
OData service: a `*` in place of the service name covers every OData service on the host. The approval evidence lists the read-only entries the proof run used, and Sign Steps checks them against the RPA Site Login selected on it.

The web GUI's own login page belongs in **Pages Where the Password May Be Typed**, as the exact host/path the browser shows.
A login page under a per-session `/sap(…)/` path cannot be listed there. Check this on your own SAP system before you
rely on the sign-in.

### Two-page sign-ins

When a `signIn` step uses `next`, list both the username page and the password page in **Pages Where the Password May Be Typed**:
the username is a secret too. After `next`, the engine checks the new page again and stops before the password is
typed if that page is not listed. Pages that receive a form POST later in the sign-in, such as a code page, a "Stay signed in?" answer
or an identity provider's post back to the site, belong in the list too, or the POST fails `policy_violation`.
The address bar does not show where a form posts: if a run stops with "signIn refused: the username field's form posts to <host/path> ...", add that host/path to the list.
Single-page identity providers may also POST the username in the background when **Next** is clicked (Microsoft
Entra's `GetCredentialType` is one): declare that path as a login page too (or in **Requests That Only Read**), or the run fails `policy_violation`.

## Settings you must type

Fifteen settings must be set directly on the node. Set with an expression, they are a configuration error, so item
data cannot switch them: **Require Signed Steps**, **Allow Private Network**, **Allow Unsigned Writes**, **Deliver
Unconfirmed Rows**, Run Steps' **Login Breaker Reset Key** (Import Steps' too), **AI Repair Reset Key**, **Show the
Model Screenshots** and **One Session for All Items**, **One-Time Code Workflow**, Import Steps' **Try Only**,
**Sign-Ins Per Hour**, **Approved Steps Workflow** and **Pool Name for the Workflow File**, and Sign Steps' **Approver
Allowlist** and **Approval Form Page**. They hold for browser and desktop steps
alike. Sign Steps' **Re-Sign an Approval** takes no expression either, nor, for desktop steps, **Desktop
Connection**, **Machine or Pool** and its **Pool Name** or **Machine Name**, nor Run Steps' **Steps From**, its
**Bot Name** and **Approved Steps Workflow**, and **Keep Queue Item Locked**. If the whole Options collection is set with one expression, n8n drops it before the node runs, and these
switches take their defaults, which are all off, **Show the Model Screenshots** included. Set Options field by field.
The RPA Browser credential's Mode, Connection Line, Endpoint URL, Token, Certificate Fingerprint
and Private Network Endpoint take no expression either: one set with an expression stops the run before the browser is
contacted, so item data cannot choose where the token goes.

## Signing and approval

**Signing.** An approval is a key-pair approval (`pw-steps/3`), held in the `signature` column of the
`playwright_steps` Data Table. Sign Steps makes it with the private key of the RPA Step Signing credential. The value
starts with `pw3.` and is a signed statement of the steps, their name, version and start site, the RPA Site Login's
credential ID, the id of the n8n instance it is for, the approver, when they approved, when the approval ends, and the
approver's **AI Repair** and **Pictures** choices. It ends after the instance policy's `maxApprovalDays`, or 3,660 days
without one. Run Steps checks it with the public keys of the **RPA Step Verification** credential (its This Instance
keys), only those listed in `signing.trustedKeys` of the [instance policy](instance-policy.md) when it lists any
(a policy with `signing.required` must list at least one), and
n8n's instance id. Run Steps needs no RPA Step Signing for it and never reads one. When one is attached, the run shows
a hint to take it off.

A signature that does not start with `pw3.` is not a key-pair approval: the run is refused with `script_untrusted`
(`not_key_pair`) before any step runs, and no setting, date or key makes it run. Approve such a bot again on the
import form, or sign its steps with Sign Steps. A value that cannot be read, a missing field or a key that is not
trusted also refuses the run before any step runs. Revoked Versions on the RPA Step Verification credential refuses the
versions of a bot below the one it names (`version_revoked`). Run Steps with **Require
Signed Steps** on (the default) runs a step list only when its signature verifies and, when **Expected Version** is
set, its version equals it. Left empty, any signed version runs. An edited row in the `playwright_steps` Data Table
fails `script_untrusted` and nothing runs; the message names the reason ([Errors](errors.md#messages)). Desktop
signatures bind the app, not a Site Login.

**Run Steps that gets the bot itself.** With **Steps From** set to **An Approved Bot**, Run Steps gets the steps
without a node before it: once per run it calls the workflow picked in **Approved Steps Workflow** (**RPA: Approved
steps**) with the typed **Bot Name**, through n8n as an Execute Workflow node does, so n8n applies that workflow's
**This workflow can be called by** and runs only a published one. The node never reads `playwright_steps` itself. The
check is the same as for mapped steps, and signed steps are always required. The node has no RPA Step Signing slot in
this mode and never reads one, also when a stored node holds one. The steps, the signature, the approver
and the expected version now come from the same row, and the expected name is the Bot Name typed on the node, so no
mapping can point at another node. Nothing in the row is believed before the check passes: an answer that is not one
row of this bot stops the run with a configuration error that names what is wrong, never the row's content. As with
an Expected Version mapped from the row, an older approved version that still verifies runs if the row names it:
Revoked Versions on RPA Step Verification is what keeps older versions from running. `check layout` counts such a Run
Steps node as a caller of **RPA: Approved steps**, as it counts an Execute Workflow node that calls it, and
`check layout --fix` puts the bot's workflow on its list of callers.

**What the instance id in an approval does.** It guards against mistakes between environments: rows copied from a
test n8n to production, or a backup restored onto the wrong n8n, do not run there, even when both trust the same key
pair. It is not a wall against someone who runs another n8n with a copy of the `playwright_steps` table and the public
key. The instance id is stored in the database (or set with `N8N_INSTANCE_ID`) and is written in every approval, so
such a person can give their n8n the same id, and the same goes for the RPA Site Login's credential ID. What they get
is only what was approved: the same steps, which open only the sites those steps were approved for. Approving
anything new needs the private key of RPA Step Signing, so that key is what to protect. An approval refused because
it was made on another instance (`bind_mismatch`), after a rebuild on a new database or a move, is signed for this
instance again on the **Re-sign approvals** page of **RPA: Approve by email**
([Templates](templates.md#re-sign-approvals), [Backup and restore](backup-and-restore.md#rebuilt-on-a-new-database)),
only when it was made with the same key pair as that page's RPA Step Signing. Re-signing changes the binding and
nothing else: the new approval is bound to this instance and to the RPA Site Login of the page's **Re-sign** node,
which may not be the Site Login the approval was made for. Before anyone confirms, the page shows for each approval
the Site Login it is bound to and the one it will be bound to, and marks it when they differ. An approval of another
key, even one this instance trusts, is never carried over to this key, so taking a leaked key out of the trusted keys
still ends every approval it made. That page never re-binds an approval made on this instance for another Site Login.

A key-pair approval fits in the `signature` column: it is at most about 22,000 characters, and n8n
stores a Data Table text column as an unlimited `TEXT` column (n8n 2.45). Only the whole Data Table's size is
limited (`N8N_DATA_TABLES_MAX_SIZE_BYTES`).

**One bot, many accounts.** A Site Login whose username and password are expressions signs in with each item's account under one signature, and the passwords then travel through the workflow's items, where whoever can open its executions can read them ([One bot, many accounts](../guides/many-accounts.md#what-it-means-for-secrets)).

**Who holds the key.** Anyone who knows the signing key can sign steps. The setup command (`n8n-nodes-rpa setup`) therefore uses only
an **RPA Step Signing** credential that its own project owns, and never one of the same name made by another user, or
one another user shared into the project. Run where n8n runs, with no API key, it works through n8n's own command
line: its project is the n8n owner's personal project, and it reads who owns what from n8n's own tables (an export
encrypted with a key of its own, removed right after; no credential's data is decrypted). Before it writes anything it
checks that the command line works on the running n8n's database. A credential's secret reaches n8n's command line in
a file only its user can read, which is removed right after, never in a command's arguments.

**What a second setup run changes.** On a form it finds, the setup command fills only empty slots: the RPA Desktop
Runner, the RPA Browser and (`--control`) RPA Control with its pool (`--control-pool`) on **Import steps**, the Site Login that `--site-login` or `--sample-site` names on
**Import steps** and **Sign steps** (not beside another Site Login), and **Allow Private Network** on **Import steps**
when `--allow-private-network` or `--sample-site` asks for it and the form has no value for it. A credential that is
set, or Allow Private Network turned off by hand, stays as it is, and the command says what was set and what was not.
With `--browser-url`, the address and token of an RPA Browser the project has change only on the API key way, when the
person answers `y` at a terminal and the new ones pass the RPA node's own test, run in a credential made for it and
deleted right after. Where the test cannot run, they change only after a second `y`; a failed test keeps the old ones.
Only the Endpoint URL and Token change: n8n merges them into the credential, and its mode, Connection Line,
certificate fingerprint and other settings stay as they are. Through n8n's command line nothing is replaced, because
its import replaces all of a credential's settings. The token is never printed.

**n8n on the compose stack.** The compose stack publishes n8n on `127.0.0.1` only, and n8n names itself
`http://localhost:<port>/`. `RPA_N8N_BIND_ADDRESS` and `RPA_N8N_PUBLIC_URL` in `.env` (both unset by default) publish
it on another address of the computer and make that n8n's address for its forms and sign-in, so that another machine,
such as the Windows machine's recorder, can open the import form. n8n's sign-in page is then open to everyone who
reaches that address, and over `http://` the n8n password crosses the network unencrypted
([desktop bot guide](../guides/desktop-bot.md#open-the-import-form-from-the-windows-machine)).

**Approval.** Nothing an import, a try or an AI repair makes is signed, or runs as an approved version, until a person
approves it and Sign Steps signs it. Before that its steps run only in an import's test run, a try or a repair's proof,
with every browser write blocked, and on the desktop only in the runner's repair and probe modes
([Desktop runs](#desktop-runs)).
- **On the form (the default).** In **RPA: Import and approve a bot**, the person who imports reviews every step list on
  the next page of the form and chooses **Approve and sign** or **Reject**. Who can approve depends on how the form
  signs people in:
  - **n8n's sign-in (the default).** The form opens only for n8n users who may run the workflow. Every later page
    asks for an n8n sign-in too, but any signed-in n8n user who has a page's address can open and submit it. A later
    page's address, such as the review page's `/form-waiting/<execution>?signature=…`, carries a signature n8n made,
    so the execution number alone does not open it. A signed-in user who has the whole address can read the steps
    there; approving still needs a place on the Approver Allowlist. So the
    approver is the n8n user who submits **Review and approve**, as n8n reports it. Sign Steps signs only when that
    user is on **Sign steps → Approver Allowlist**, and the row records their n8n address. Nobody signed in, or a user
    not on the list, signs nothing. Removing a person from n8n, or from the list, ends their access. An n8n user who
    may not run the workflow gets n8n's own page, "Authorization unavailable. You do not have sufficient permissions to
    authorize this request.", and nothing is imported. To let them import, the owner shares the workflow with them
    (**Share** on the workflow) or moves it to a project they belong to.
  - **Basic Auth (`--form-login basic`, for approvers with no n8n account).** Anyone who has the form's user name and
    password can open the form. The pages after the first are not behind the password: anyone who has a page's
    address can open and submit it, and n8n puts that address in the browser's address bar. The row records the
    address in **Sign steps → Approver Allowlist**, not who approved.
- **The form's address.** The setup command gives the form a readable address, `/form/rpa-import`, so that it can be
  typed on another machine. The address is not a secret: the form's sign-in decides who can open it, in both ways
  above, and the pages after the first keep their own addresses, which n8n signs. A form of a Site Login's own
  (`--new-workflow --site-login`) gets `/form/rpa-import-<its name>` under the same rules, and signs with the same RPA
  Step Signing key.
- **Values in the form's address.** n8n fills the fields of every page of a form, the review page too, from the
  address the form was opened with. So the import form refuses an address that carries values, before anything is
  read or imported, and an approval never arrives with its answer chosen by whoever made the link.
- **By email (an option).** Set `approval` to `by email` in the import form's **Settings**, and each step list goes to
  **RPA: Approve by email**, which emails a named approver. The approval link is a bearer link: anyone who receives or
  forwards it can approve. Send it to one person. The AI repairs of **RPA example: Scheduled bot with self-repair** use
  this path. In both approval emails, each `<`, `>` and `&` from the steps or the page is shown as `‹`, `›` and `＆`, so
  that no text from them is read as markup by the email. An address in that text has an invisible space inside `://` and
  after each dot, so most mail programs do not make a link of it. A copied address carries those spaces: read the
  address on the review page, or in the steps in n8n. When Sign Steps refuses to sign after the approver clicks Approve
  (the approver not on its Approver Allowlist, a missing credential), or a higher version was approved meanwhile, the
  row is marked `failed`, not `rejected`, and the approver gets a mail saying it was not signed and why. The data feed
  does not repair that bot again while that row is newer than the version in use.
  For a repair, the emails and the review page show each step the repair changed, added or removed as it was in the
  approved version and as it is now. What it was comes only from the stored row of that version, worded by Sign Steps'
  check and only when the row's signature fits, never from what the repair sends; when that is missing, they say so and
  to read every step. Each email subject and review page title names the version with the first 8 characters of its
  steps hash, so two step lists sent as one version number do not read alike.
- **What each step says.** The review page builds each step's sentence from the step itself: what it does, where, and
  the value it types or chooses. A secret's or a variable's value is never shown. A variable is marked from what the step
  types or chooses, never from its description. A step's description comes from
  whoever wrote the steps. When it says something else than the sentence, it is shown beside it in grey, as `(the
  author calls it: …)`, or as `(the AI describes it as: …)` on a step the chat model wrote (a step that a repair or a
  first build from the Goal added or changed, as the change list names it). It is shown in red, as `(described differently as: …)`, when its first word names another kind
  of action than the step does (for example "Read" on a step that clicks), or when it names a site that is not the
  step's own or the start site, or when it states a value that none of the step's own fields holds: a text it puts in
  double quotes, an ISO date, or a number of three or more digits (for example `"2026-09-30"` on a step that types
  2026-09-15, as after a value was changed and the description was not). A description that states no such value is
  judged by the action and the site alone. The red mark catches a description that names another action, site or
  value. It does not judge the rest of the words: the sentence built from the step is what will run, whatever the description says.
  A step that finds its control by its place, not by what it is, is marked in grey: by its row (a desktop name such
  as `Vendor Row 1` with no id, as the recorder's bar marks it) or by its position (a desktop condition's `index`, a
  browser selector such as `tr:nth-child(1)`). At each run it acts on whatever is in that place then, so a later step
  that saves or posts acts on that too. The
  approval emails show the same sentences and the same marks. Sign Steps refuses to sign when the step sentences shown for approval differ from the steps it is asked to sign.
- **Allowed requests and optional groups (browser steps).** The review page lists the writes the import's test run
  blocked, `Step 7 sends POST portal.example.com/export.asp`, unticked, and takes other requests and optional groups
  as typed lines. Sign Steps signs exactly the ticked and typed ones with the steps, refuses steps that already carry
  them, and says what it signed on the page that confirms the approval. Ticks and lines start from the approved
  version only when its signature fits and the step is unchanged ([Steps](steps.md#allowed-requests)).
  - **Who decides what may be written with a Site Login.** With **Approvers May Allow Requests** off (the default, and
    every Site Login saved before the field existed), the Site Login's owner decides: a ticked request runs only when
    it is also in **Forms It May Submit**, and Sign Steps refuses it otherwise. Turned on by whoever may edit the Site
    Login (the setup command turns it on for the sample site's Site Login it makes), whoever may approve on the import
    form (the Approver Allowlist) decides which exact requests a step may send on the Site Login's sites.
  - A run variable can only skip an approved group: `true` runs it, `false` or no value skips it, and anything else
    stops the run before the browser opens. A group never holds the sign-in, and a group that holds a check may not
    come before a write. No run variable decides whether a step with an allowed request (`allow`) runs or which
    element it acts on: a variable condition (`when`) on such a step is refused, and so is a variable in any of its
    locators, its `when` and `expect` and their fallbacks included, as for every step that writes.
  - Steps the test run stopped in, at a form post that would load a new page, come to approval partly replayed: the
    steps from that one on were never run. Any other stop fails the import. Only POST, PUT, PATCH and DELETE are
    learned; a refused GET stops the import as before. They are approved on the import form only: **RPA: Approve by
    email** refuses them, and an approval by email signs no group and no allowed request. Steps whose test run blocked a
    request they send (a background save, for example) are approved on the import form only too: approved by email they
    would stop at that request on every run. RPA: Approve by email refuses both kinds and mails its approver why; with
    approval by email the import form does not send them, and its last page says why and to approve them on the form.
- **Desktop writes.** The review page asks "Which of these steps save, send or submit?". The ticked steps are signed as
  writes. A write mark only matters where the runner's policy lists the control or key (see [Desktop runs](#desktop-runs)).
- **A desktop AI repair** comes to approval as a whole new version, as an import does: every step is listed, none is
  marked a write, and the approver ticks the writes again. In the approval email each step says what changed and
  whether the proof ran it (as the run reported it). What changed comes only from the comparison with that version's
  row in `playwright_steps` when it is the active row and Sign Steps' check says its signature fits: as approved,
  changed or not in that version, and a warning when the steps the run says it retargeted or added are not the steps
  that comparison finds changed or added; so do the starting ticks. Otherwise
  the email says the steps could not be compared, labels the steps the run reports it retargeted or added, as the run
  reported them, and no box starts ticked. Sign Steps signs only a version higher than its base (a
  number) with a well-formed proof, refuses a proof that claims to have run past the first step that is a write or looks
  like one, rebuilds the evidence line from the proof, and refuses an item that marks a write. The approval-by-email
  workflow sends a desktop AI repair for approval only as a higher version than the one in use.
- **Changing or signing again on the form.** With **Bot file** left empty, the form's next page shows the steps of the
  `active` row of the name typed, and a name it does not find ends on a page that lists every approved bot's name.
  When that row's signature does not fit the form, the person first says why, on a page that shows no step: a bot
  approved on another import form ends there, and only "I changed the signing key or the row was changed" shows the
  steps.
  With its box left empty, the steps signed again are the row's own, read in n8n: they do not pass through the browser.
  **Change values** sends only the values and control names back, from a page of fields: n8n puts each one into the
  row's steps, as text, in place of the old one at the place it was read from, and into the step's own description
  where that quotes the old one. A value with `{{` is refused, because steps read `{{` as a variable. n8n fills the values
  page's fields from an address only through the form's first page, which refuses an address with values.
  What comes back from those pages is a new import: the same review page, the same checks by Sign Steps, the approver on
  the allowlist, and a new row that supersedes the old one only when it is approved. Nothing is signed again without a
  person's approval. Those pages are later pages of the form, as the review page is:
  - With n8n's sign-in, only n8n users who may run the workflow reach them through the form. Any signed-in n8n user
    who has a page's address can open it and read the steps or the names.
  - With Basic Auth, anyone who has the form's password reaches them, and anyone who has a page's address can open it.

  Sign Steps refuses steps that hold a Site Login secret, and a secret variable appears in steps only by its name.
  Steps still show the sites, apps and fields they use and the other values they type. The page says who can open it.
  The review page's first line, worked out in n8n from the row it read, says whether, where and how the steps submitted
  differ from the approved version, so a slip in the box shows before anyone approves: the two step lists are lined
  up first, so it names the steps removed, added and changed (a very long list is compared step by step and says
  so). It compares with the row as
  stored: when that row's signature does not fit the form, the line speaks of the stored version, never of the
  approved one, and never says unchanged.
- **The step editor.** The review page and the change page link the steps to the step editor, a page where the
  reviewer corrects, removes or moves steps and sees at once whether they are valid. It is a static page at a public
  address of your n8n: the **Step editor** webhook of the import form, at a random address the setup command gives
  each copy of the form (or n8n's editor gives one imported by hand). It answers every visit with the same page and
  reads nothing from the request. It holds no data, no credential and no key, and it never signs:
  - **It cannot reach n8n's session or any network.** n8n serves every webhook's answer in a sandbox with an origin of
    its own, so the page cannot use the reviewer's n8n sign-in or read n8n's pages. The page itself forbids every
    request, form post and outside script (its Content-Security-Policy), and it opens no steps when n8n serves it
    without that sandbox (`N8N_INSECURE_DISABLE_WEBHOOK_IFRAME_SANDBOX`): it says so instead. Step text is shown only
    as text, never as markup.
  - **The steps travel in the link's fragment** (`#steps=…`). A browser never sends a fragment to a server, so they
    never reach n8n, but the link stays in the reviewer's browser history. Steps name secrets (a secret variable by its
    name, the sign-in through the Site Login) and never hold them, so neither the link nor the editor holds a secret.
  - **Edited steps come back only as a new import.** The editor's Copy and Download give the steps to paste on the
    review page (a new import of one step list), on the change page, or to upload on the import form. Each way checks
    them again, tries them again where an import does, and shows the review page: nothing edited runs or is signed
    without a person's approval there.
- **An old key or an edit.** A row signed with an older key and a row changed in the Data Table after it was approved
  look the same to the current key: neither verifies, and the old key is gone. The row's `hash` column is not keyed,
  so whoever changed the steps could also change it. The form therefore cannot refuse an edited row. It says so on
  the page, and the person approves the steps as the review page shows them, every step in full.

### Agents and the n8n MCP

A coding agent that builds bots ([AGENTS.md](../../AGENTS.md)) reaches n8n through n8n's MCP server, which the person
connects with the n8n owner's account. The owner can use the RPA Step Signing credential, so whoever holds that
connection can sign, as with other RPA tools, where whoever runs the robot can also change it. That a person approves
is a rule the agent is told to keep, not a lock: see [Accepted risks](#accepted-risks). These guards make a
self-approval, by accident or on purpose, harder and visible:
- **Signing only where approval happens.** Sign Steps signs, and records a decision, only in the two kinds of
  execution the approval paths run in: the import form at its production address (n8n's `webhook` mode) and **RPA:
  Approve by email** called as a sub-workflow (`integrated`). In any other execution it signs nothing and stops with
  `Sign Steps does not sign in a test run (execution mode manual): approve on the import form or by email`, naming the
  mode. That covers a test run (**Execute workflow** in the editor, a form's test address, the MCP's `test_workflow`,
  where any node's output can be pinned), a retry or an evaluation that replays earlier data, a schedule, and any mode
  n8n adds later. **Check Only** still answers everywhere. So the import form's test address cannot sign: approve on
  its production address.
- **Never in a workflow the MCP can see.** Sign Steps signs nothing, and records no decision, in a workflow with
  **Available in MCP** on, whatever the mode: it stops with `Sign Steps does not sign in a workflow the n8n MCP can see
  (Available in MCP is on in its settings): approve on the import form or by email`. **Check Only** still answers. An
  agent can change and run such a workflow through the MCP, so neither **RPA: Coding agent access** nor a workflow an
  agent builds and keeps visible to the MCP can sign, even with Check Only turned off. The approval workflows are hidden
  from the MCP, and a sub-workflow reads its own settings, so they sign as before.
- **A mail for every signed version.** After each signed row, the approvers get one mail with the bot's name, the
  version, who approved it as the row records it, and how. **RPA: Approve by email** says it in **Email signed steps**,
  the confirmation it already sends its approver (**Settings → approver**), with "approved by email". **RPA: Import and
  approve a bot** sends it from **Notify approvers** to the addresses on **Sign steps → Approver Allowlist**, with
  "approved on the import form", and no steps, signature, hash or link. That node comes turned off, because n8n
  publishes a workflow only when each mail node it uses has a mail account: pick an SMTP credential on **Notify
  approvers** and turn the node on (its note and the form's **Set once** say so). A mail that fails does not undo the
  signature, as the row is saved first.
- **Hidden from the MCP.** The scheduled bot example, the approval-by-email workflow and the import form come with
  **Available in MCP** off (`availableInMCP: false` in their settings), and the setup command writes it on each form it
  makes or updates, through the API and through n8n's command line. An agent connected through the MCP then cannot find,
  change or run them there. A form the setup command reuses as it is keeps its settings: when the MCP may see it, the
  command says so. A workflow imported from an older copy of these templates keeps its own setting: turn **Available in
  MCP** off in its settings by hand.
- **One workflow for the agent.** The setup command makes **RPA: Coding agent access** with **Available in MCP** on: the
  one RPA workflow the MCP shows. Its only Sign Steps node has **Check Only** on and only checks; as the MCP can see
  the workflow, Sign Steps signs nothing there even if that is turned off. Its `try` runs
  the steps up to the first one a try may not run, once, with every write blocked, AI repair off, and nothing sent
  for approval. What it says the Site Login must list (`siteLoginNeeds`) is labelled `seen` when the run's traffic
  asked for it, or `declared` when only the agent's document names it (a `goto`, a `submit` or a download through a
  form) and the try never went there: the document alone can name any site. `n8n-nodes-rpa site-login sheet` shows
  the declared ones apart, with a line telling the person to check them before adding them. A try follows **Options → Allow Private Network** on its **Try steps** node as the person set it (off
  in the template), and `approve` follows it on **Import for approval**. With it on, a try, and the test run and
  replay of `approve`'s import, open a private address only on a site named in the workflow or its credentials: with a
  Site Login, its **Sites the Browser May Open**; without one, **Also Allow These Sites** as typed on that node. A
  start URL from the agent's request or from the step document is not enough on its own: without a Site Login, a try
  or an `approve` whose start site is on your own network is refused until that site is in **Also Allow These Sites**,
  and the message says so. The import does this in every workflow with **Available in MCP** on; in the import form,
  hidden from the MCP, the file a person uploads still decides the start site. The agent cannot change a Site Login
  over the MCP; an MCP connection that may edit workflows can change the node's options, including in the agent's own
  copies of the entry, so with such a connection the Site Login's sites are the limit you set, and the options are
  what you let the agent decide. `--allow-private-network` turns the option on on **Try steps** and **Import for
  approval**. A try also follows **Options → Debug Trace** as the person set it (Never in the template): with a trace,
  the try's item carries it as binary `trace`, and an execution n8n saves keeps it. A try delivers nothing, and its
  trace follows that: it holds no file the browser downloaded, whatever its type (only its request, name and size),
  and no response body of a write, whether the try blocked it, learned it or sent it to sign in. Page snapshots and
  the other responses stay, scrubbed as above, and values typed into forms stay in it: a file that page script fetched
  and then saved stays as the response to that fetch. Each run
  of the setup command brings the entry up to this version's template and keeps what the person set on **Try steps**
  and **Import for approval**: their credentials, options and switches. Only the template's own wiring is put back:
  the operation, the source and the expressions that read the agent's request, **Try Only** on **Try steps**, and
  **Version** on **Import for approval**. Its `approve` hands the steps to **RPA: Approve by email** and never returns
  the approval link. The address of its trigger answers only a header whose random value the setup command made and
  never prints (the MCP's `execute_workflow` does not use that address). Import Steps' **Sign-Ins Per Hour**
  (10 on this workflow) limits how often one account signs in an hour, successful sign-ins included; the count is kept
  beside the login breaker (in Redis when the node shares it across workers). `approve` sends one approval of a bot at
  a time, but two `approve` calls close together can both pass that check, because RPA: Approve by email writes the
  pending row a moment later. Both then take the same version. RPA: Approve by email usually refuses the second one
  (**Version taken**), though the agent was already told it was sent. When the two truly overlap, both reach the
  approver as the same version, and the later approval supersedes the earlier one.
- **Rules for the agent.** AGENTS.md tells the agent never to sign, never to edit or copy the approval workflows, never
  to add, edit or run a Sign Steps node or bind RPA Step Signing to one outside **RPA: Coding agent access** and its
  copies, whose Sign Steps node keeps **Check Only** on, and never to read the approver's mail.

**A stricter layout (an option).** For approval that the agent cannot get around, its n8n user must not be able to use
the RPA Step Signing credential. Connect the MCP as a separate n8n member instead of the owner, and keep RPA Step
Signing, the import form and **RPA: Approve by email** in the owner's project, not shared with that member. The agent
then builds and tests workflows, and only a person who can use the key approves. The member's workflows can hold Run
Steps: it needs only RPA Step Verification, which cannot approve. The member's bots then get their approved steps from **RPA: Approved steps** in the approvals
project, which lets in only the workflows on its list of callers ([Who may read approved steps](#who-may-read-approved-steps)):
`npx n8n-nodes-rpa check layout --fix` puts each one that calls it there, after you read the list. On a new n8n with
projects, `npx n8n-nodes-rpa setup --profile enterprise` sets this layout up in two projects and lists what is left
for you; [Check your layout](#check-your-layout) shows what is still open. The [instance policy](instance-policy.md)
it writes, when none is there yet, requires approvals (`signing.required`) and lists the key that approves steps
(`signing.trustedKeys`): Run Steps then runs only steps approved with that key, and AI repair of desktop bots does not
start. The key is the one the run made, or the one it reused, whose fingerprint it reads from n8n's tests of RPA Step
Signing and RPA Step Verification. When it cannot read one, it writes and prints no policy, and says how to get the
fingerprint. A policy file already there is not switched: the profile says whether it lists trusted keys, adds the
run's key to a list that is there, and says when it does not require approvals and gives the line to add. A policy
there that requires approvals and lists no trusted key is not valid: the profile says so first, with the `keys trust`
line that fixes it.

With bots approved in one project and run in another, each of these is needed. The profile does the first but for
**RPA: Approve by email**, and lists that, the second, the agent entry's part of the third and the fourth under "Left
for you":

1. RPA Step Signing, the import form, **RPA: Approve by email** and **RPA: Approved steps** in the approvals project,
   and nobody who edits bots in it.
2. RPA Step Verification, RPA Browser and each RPA Site Login in both projects: owned by the bots project and shared
   with the approvals project (each credential's **Sharing** tab). The import form uses them, and an approval holds the
   Site Login's credential ID, so a bot runs only with the very Site Login it was approved for.
3. The caller setting (**⋯ → Settings → This workflow can be called by**, the workflows in a list) of each workflow of
   the approvals project that bots call: **RPA: Approved steps** (`check layout --fix` sets it); **RPA: Approve by
   email**, called by the agent entry and by each bot that sends its repairs for approval; **RPA: One-time sign-in
   code**, which Run Steps calls for a sign-in's code, when it is there; and **RPA: Operations**, when the bots'
   **Error Workflow** is the one of the approvals project, as n8n checks an error workflow's caller setting too. A
   workflow without the setting gets n8n's default, `N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION`, which is its own
   project only. The coding agent, a member of the bots project, does not see **RPA: Approve by email** or **RPA:
   One-time sign-in code** there: a person wires approval by email and the one-time code into each bot.
4. **RPA: Operations** in each project: `playwright_runs` is a table of each project, so the bots' runs are in the bots
   project's own table, and **RPA: Operations** deletes old rows of its own project only. Run
   `npx n8n-nodes-rpa setup --alerts <address> --project-id <bots project id>`: it makes **RPA: Operations** there and
   stops with exit 2, as no mail account is picked on its **Send alert** yet. Pick an SMTP account there in n8n, run
   the same command again to publish it, and set it as the **Error Workflow** of each bot there: it is then in the
   bots' own project, and needs no caller setting. In the approvals project, the same command with that project's id
   (once **RPA: Approve by email** there has its mail account) cleans up old step rows. Each run of
   `setup --profile enterprise` keeps both up to date.

**Key pairs.** RPA Step Signing holds a Key ID and the private key of a key pair, and signs. The **RPA Step
Verification** credential holds only public keys, which cannot approve anything: a workflow that has it runs approved
steps but cannot approve any.

**Key commands.** `npx n8n-nodes-rpa keys` works on files only; n8n's API never gives a key back, so each command
says what is left to do by hand in n8n:

- `keys rotate --out <file>` makes a key pair. The private key goes only into that new file, readable by its user
  only: paste it into RPA Step Signing, then delete the file. It prints the Key ID, the fingerprint and the public key
  to add to RPA Step Verification → Public Keys, where the old key stays until its bots are approved again.
- `keys trust <fingerprint>` adds a key to `signing.trustedKeys` of the instance policy file (`--policy-file`, or
  `RPA_POLICY_FILE`). To a policy that lists none it adds the first, and from then on only the listed keys approve.
  It also fixes a policy that requires approvals and lists no trusted key, which is not valid.
- `keys retire <fingerprint>` takes an old key out of that list once its bots are approved again: bots approved only
  with it stop.
- `keys revoke <fingerprint>` takes a key whose private key is no longer secret out at once: every bot approved with
  it stops until approved again. Remove it from RPA Step Verification at once too, and replace RPA Step Signing if it
  holds it.

No command prints a private key or takes one on its command line. The last trusted key is never taken out: trust
its replacement first. Under `signing.required` that also keeps the policy valid, as it needs at least one trusted
key. The policy
file is checked before and after, and written again in one step; n8n reads it again on the next run. With the `audit`
key in that policy (for `keys rotate`, give it with `--policy-file`), each change is an audit event, and the command
says whether it was accepted ([Events of the key commands](audit-events.md#events-of-the-key-commands)). The order to
run them in: [Rotate the signing key](#rotate-the-signing-key).

### Who may read approved steps

A bot gets its approved steps from **RPA: Approved steps** ([Templates](templates.md#rpa-approved-steps)), which
returns rows of `playwright_steps`: how a bot works, step by step, and who approved it. Who may call it decides who
may read that, so it is a decision for an approver or an administrator, made in its **⋯ → Settings → This workflow
can be called by**:

- **Workflows in the same project** (as shipped). Only the workflows of the project that holds the approvals read
  them. When everything is in one project, as the setup command puts it, every caller is there and nothing else is
  let in.
- **Workflows in a list.** Each caller is let in by its workflow id, one by one; n8n then lets in only the workflows
  on the list, those of the reader's own project too. Each new bot workflow is added to the list before it can run;
  until then its call fails with n8n's own message. The list is the record of which workflows read approved steps.
  `npx n8n-nodes-rpa setup --profile enterprise` puts the agent entry on it, and `npx n8n-nodes-rpa check layout --fix`
  each other workflow that calls the reader and is not on it, after you read the list and type `CHANGE`.
- **Any workflow.** Every workflow of every user of this n8n can then read every bot's steps and its approver. On an
  n8n several teams share, one team can read another team's processes. No command of this package chooses it, and
  `check layout` reports it.

The rows hold no secret: a signature fits only its Site Login and the key it was signed with, and running the steps
still needs the credentials on the bot's own Run Steps node. What a caller learns is the process and the approver's
address. Each `want` returns only what its caller needs: only `active` and `status` give steps, a signature and the
approver, for the one version that runs.

### Check your layout

`npx n8n-nodes-rpa check layout` reads n8n through its public API, with the API key in `N8N_API_KEY` (`--url` for
n8n's address), and says whether the people who edit bots can approve them, and whether each bot can get its approved
steps. It changes nothing, and it never prints a key, a secret or a credential's data: it reads none, and names what it
finds. Each finding is one sentence: what is wrong, where (the workflow, node, credential, project or person, by name),
and the one thing to do. Archived workflows are not looked at, by it or by `--fix`: a Run Steps node in one keeps the
credentials it has, and `check layout` reports it once the workflow is unarchived. It finds:

- a Run Steps node that holds RPA Step Signing;
- any other RPA node that holds RPA Step Signing in a workflow outside the approvals side, such as **Check the active
  version** of the agent entry in the bots project;
- an approval workflow and bot workflows in one project;
- RPA Step Signing in, or shared with, a project that holds bot workflows;
- a person in the project of the approval workflows and the signing key who edits in a project of bots;
- the coding agent's workflow (Available in MCP on) in the personal project of an owner or admin, or in a project that
  holds the signing key or an approval workflow;
- an RPA Site Login or RPA Secret Variables credential with **Require Instance Policy** off while an
  [instance policy](instance-policy.md) is in force (read from `RPA_POLICY_FILE` or `RPA_POLICY` where the command
  runs, as the node reads it). n8n's API never shows a credential's data, so this is read from n8n's own test of the
  credential, which ends with `Require Instance Policy: on.` or `off.`;
- an instance policy where the command runs that requires approvals (`signing.required`) and lists no trusted key
  (`signing.trustedKeys`), which is not valid: the finding gives the `keys trust` line that fixes it, with the
  fingerprint n8n's test of RPA Step Signing names;
- an n8n without projects: "This n8n has no projects, so approvals and bots cannot be separated here.";
- a copy of **RPA: Approved steps** (by its name, or by the stamp it was copied with) outside the approvals side, the
  projects that hold an approval workflow or own RPA Step Signing: it answers from its own project's
  `playwright_steps`, which no approval writes. Delete or rename it, and point its callers at the one of the approvals
  project. Its callers are not checked, and `--fix` never writes its list;
- **RPA: Approved steps** that any workflow may call;
- a workflow that calls **RPA: Approved steps** and is not let in by its **This workflow can be called by**: it cannot
  run;
- a workflow outside the approvals project that uses `playwright_steps` itself, other than the import form,
  **RPA: Approve by email**, **RPA: Approved steps** and **RPA: Operations**: it gets that project's own table, which
  no approval writes;
- an Import Steps node of the import form or of **RPA: Coding agent access** that hands a bot over with no
  **Approved Steps Workflow** picked.

What n8n's API does not show is listed apart under **Could not check**, with what to look at by hand, and does not
change the exit code: which n8n user the MCP connects as, project members the API key may not list, a test that does
not say, and who may call an **RPA: Approved steps** whose settings do not say (this n8n's default,
`N8N_WORKFLOW_CALLER_POLICY_DEFAULT_OPTION`, decides, which n8n's API does not show; its callers are then not checked).
Exit codes: 0 no finding, 1 findings, 2 it could not look (no API key, n8n refused it or would not list what it
reads, a usage error). `--json` prints the findings, what could not be checked and the notes as one JSON object.

`--fix` lists every change it would make, asks once, at a terminal (type `CHANGE`), then makes them:

- On every Run Steps node that holds RPA Step Signing, it puts RPA Step Verification in its place, and changes nothing
  else. It picks the RPA Step Verification of the workflow's own project (owned by or shared with it), and refuses a
  workflow, with the reason, when the project has none or several, or when that RPA Step Verification would not check
  the bots the key approved: when it does not hold that key pair's public key as a This Instance key. n8n's test of
  each credential tells (the fingerprints it names, never a credential's data).
- On the list of callers of **RPA: Approved steps**, it adds each workflow that calls it and is not let in. A workflow
  calls it with an Execute Workflow node that picks it, or with a Run Steps node whose **Steps From** is **An Approved
  Bot** and whose **Approved Steps Workflow** picks it (a node turned off, or a workflow given by an expression, does not
  count). Its **This workflow can be called by** becomes the workflows in a list, with every workflow that calls it and was let in before,
  those of its own project too, so that no running workflow is shut out; `setup --profile enterprise` follows the same
  rule. It never chooses **any workflow**, never takes a caller off, and never adds a workflow that does not
  call it. Adding a caller decides who may read approved steps, so the list names each workflow, its project and when
  it last changed; n8n's API does not say who changed it, so look at each in n8n before you type `CHANGE`.

Each published workflow gets a new version and is published again, as Publish in n8n does (its triggers are registered
again; running executions are not stopped). Each workflow is read again right before it is written and read back after;
one that n8n did not keep as written is counted as not changed. An API key that may not publish a workflow leaves it
saved as a draft, still live with the old version: publish it in n8n. It goes on after a workflow that fails and ends
with the counts (changed, saved as a draft, refused, failed); it exits 1 unless every listed change was made.

## Secret variables

The **RPA Secret Variables** credential holds name and value pairs for passwords and other secrets that steps type as
`{{var.name}}`. Run Steps masks every value from the start of the run in outputs, errors, traces, screenshots and what
a chat model sees. Only signed steps type one: in the browser a `fill` with `secret: true`, on the desktop a `fill` of
exactly `{{var.name}}`. Any other use of a value is refused. Each value must be at least 4 characters.

**Where its values may be typed.** The credential is not tied to the steps that were approved. A signature binds the
steps, not the secret variables that a workflow attaches.
So whoever can approve steps, and can select this credential on a Run Steps node, chooses where its values go. With
approval on the import form, that is anyone who can open the form. The workflow file an import hands over names this
credential by name only, `RPA Secret Variables account` (the name n8n gives the first one made), on each Run Steps
whose steps type a secret variable, and n8n selects it when exactly one credential in the project has that name: the
person importing does not pick it, and **May Be Typed Into** is what limits where its values go. That optional field
lets the owner of the secrets limit it. List one entry per line:
- an app's program file name for desktop steps, such as `ErpDemo.exe` (compared without case, by file name, as the
  runner compares it),
- a site's exact host for browser steps, such as `erp.example.com` (read as Also Allow These Sites reads a host: no
  wildcards, no path, a port only when it is not the default one).

With the field filled, a desktop run of an app that is not listed is refused before the app starts. A browser step
that would type one of the credential's values is refused before it types, unless the page's host and the host of
the frame that holds the field are both listed. The check looks at the value, not the variable's name, so the same
value under another name is checked too. Both refusals are `policy_violation` and name the field and the app or
host. A line that is neither an app nor a host stops the run before it starts. Empty, the field limits nothing, as
before.

What it does not do:
- A listed app or site gets the values. A field there that saves a value where someone else can read it is still
  reachable by approved steps.
- It does not limit the RPA Site Login. Its password goes only to its own Pages Where the Password May Be Typed.
- Whoever can edit this credential can change the list.

We recommend:
- Fill in May Be Typed Into with the apps and sites the secrets belong to. A site that signs in on another host than
  it works on needs both hosts.
- Share an RPA Secret Variables credential only with people you would trust with its values.
- Keep the import form, and the workflows that run bots, with those people, or turn on approval by email so that a
  second person approves.

## Secrets from an external secrets store

The RPA Site Login's **Username**, **Password** and **TOTP Secret** may come from the secrets store you connected to n8n
(n8n's external secrets feature), so that the credential holds a reference and not the secret. In each field choose
**Expression** and type

```
{{ $secrets.<store>.<secret name> }}
```

for example `{{ $secrets.vault.portal_password }}`, where `<store>` is the name the store has in n8n's **Settings →
External Secrets**. n8n saves it as `={{ $secrets.vault.portal_password }}`. Nothing else is needed on the node.

**What it needs.** Self-hosted n8n 2.45 or later (the versions this node supports, [Compatibility](compatibility.md)) with
n8n's External Secrets feature, which is part of n8n's Enterprise plan and needs its licence. Which stores n8n
connects to is n8n's list, not this node's. n8n 2.x's new execution engine (Engine v2) does not support `$secrets` yet:
there the run stops with n8n's own message. Only the three secret fields take a reference. **Login Page URL** and the
lists of sites take no expression at all: n8n hands them over as text, so a reference there is refused as not a URL or
not a site, and they are never read from an item (see [Settings you must type](#settings-you-must-type) for the
node's own settings).

**Who chooses which secret is read.** n8n's rules for a project's access to a store are the only boundary: any secret
in a store the credential may use can be read by a reference, and the value is typed into the portal as the password.
So never let item data choose the secret's name freely. `{{ $secrets.vault[$json.account] }}` lets whoever writes the
items (the person who edits the account sheet, a webhook caller, an editor of the workflow who may not read the store)
pick any secret the credential can reach, have it typed into the portal, and learn from the run whether a name exists;
a Username looked up this way is shown unmasked as `account`. Instead:
- put a fixed prefix in the expression, `{{ $secrets.vault['portal_' + $json.account] }}`, so that an item can reach
  only that family of names;
- keep the bot's logins in a store (or a connection scoped to the project) that holds nothing else;
- never build a Username from `$secrets` and item data.

**When it is read.** n8n reads the secret each time Run Steps, Sign Steps or Import Steps reads the credential (once per
item, so each item may also use `{{ $json… }}` in another field) and gives the node the value. The node never reads
the Site Login in a trigger. n8n keeps a copy of the store's values and refreshes it itself, so a changed secret
reaches the runs after n8n's next refresh of that store.

**When a secret rotates.** The next run uses the new value.
- The credential's id is what a signature binds, so approved steps stay approved.
- After a login the site refused, a new password or a new TOTP Secret gets one new try, as with a typed one
  ([Errors](errors.md)). A new user name is another account with its own breaker.
- Rotate in the store first, wait for n8n's refresh, and keep the old password valid until a run has signed in with the
  new one.

**When a secret cannot be read.** The item stops before a browser opens, with a configuration error and no change to
the breaker:
- n8n could not read it (the secret does not exist, the store is not connected, the project may not use the store,
  the feature is not licensed, or Engine v2): `The RPA Site Login's secret could not be read (Could not load secrets:
  …), so no sign-in was tried.` The reason in brackets is n8n's: its description tells a store that cannot be reached
  from a secret that was not found.
- A field still holds a reference, because n8n did not resolve it (a value saved without the leading `=`, for example):
  `The Password of the RPA Site Login still holds a $secrets reference …`. Text with `$secrets.` or `$secrets[` in it is
  never typed into a page.
- A TOTP Secret that came back as something other than text (an object, a number, null: what n8n hands over when a
  reference has a typo or fails) is refused: `The TOTP Secret … came back as something other than text`.
- A Username or Password that came back empty or not as text: `Username and Password are required: one came back
  empty or not as text …`. Check the reference.
- A TOTP Secret that is empty is a Site Login without one: no one-time code is made, and the run goes on and ends as it
  does for a Site Login without a TOTP Secret when the site asks for a code (`auth_blocked`). n8n cannot tell an empty
  secret, or a reference with a typo that n8n turns into no value, from a blank field.

**What the node sees, keeps and shows.**
- It gets the values n8n resolved, in memory, for the run.
- It masks the Password and the TOTP Secret as it masks typed ones ([Browser runs](#browser-runs)): in outputs, errors,
  logs, traces and screenshots, in the usual encodings. No output item and no table holds them.
- The user name is not treated as a secret, whether it is typed or comes from a store. It is shown as `account` on the
  run's items, given to the One-Time Code workflow, and a hash of it is part of the breaker's key. There is no option
  to hide it.
- After a login the site refused, the breaker keeps in the workflow's static data a salted, slow hash of the user name
  and password (and of the TOTP Secret when there is one), so that a corrected login gets one try. Whoever can edit the
  workflow or read its static data through n8n's API can read it, and could test guesses against it offline. A
  password rotated in the store is a different hash.
- Unlike a Password that reads the account's item (`{{ $json.password }}`), a reference puts no password in an item, so
  it is not in the executions n8n saves ([One bot, many accounts](../guides/many-accounts.md#what-it-means-for-secrets)).
- **Test connection** on the credential checks the sites and the shape of the fields on the values n8n resolved and shows
  none of them. It does not sign in. n8n resolves the reference for the test without the project's restriction on
  stores, which it applies only when a run reads the credential, so the test can pass while every run fails: the first
  run is the real check. If n8n cannot read a secret the test shows n8n's own message.

**What was checked.** The unit tests run n8n's expression engines over a stub store with n8n's `$secrets` rules, and
n8n's source was read for the rest (version 2.45.7). Not run: a licensed n8n with a real store, a queue-mode worker
(it reads the secret itself, so it needs the store too) and a sub-workflow. Check those once on your own n8n before you
rely on them.

## Rotate the signing key

Rotate the key pair of **RPA Step Signing** with the `keys` commands, for example on a schedule or when someone who
could use the key leaves. The bots approved with the old key keep running until you take it out (steps 6 and 7), so
nothing stops while you approve them again. The commands work on files only and say what is left to do in n8n
([Key commands](#signing-and-approval)). `setup --replace-signing-key` is not the way to rotate: it is for a key that
is lost, or a shared key of release 0.2, which no longer signs
([If the signing key is lost or changed](#if-the-signing-key-is-lost-or-changed)).

1. Make the new key pair: `npx n8n-nodes-rpa@<version> keys rotate --out <new file>`, with
   `--policy-file <the policy file>` when the policy has an `audit` key. The private key goes only into that new file,
   readable by your user only. The command prints the new key's Key ID, fingerprint and public key. Note the old key's
   fingerprint too: the test of RPA Step Verification in n8n lists each key with its Key ID and fingerprint.
2. In n8n, open **RPA Step Verification** → **Public Keys** and add the new key beside the old one: its **Key ID**,
   **Use** **This Instance**, and its **Public Key**. Keep the old key there: the bots approved with it run only while
   it is there. Each Key ID listed must be its own: the command names every new key by its date and the start of its
   fingerprint, so a key made the same day still gets its own.
3. When the instance policy lists trusted keys (`signing.trustedKeys`), trust the new key:
   `npx n8n-nodes-rpa keys trust <new fingerprint> --policy-file <the policy file>` (or with `RPA_POLICY_FILE` set as
   n8n has it). n8n reads the policy again on the next run. Without such a list, every key RPA Step Verification holds
   is trusted already.
4. In n8n, open **RPA Step Signing**: the new **Key ID**, and as **Private Key** the text of
   the new file. Save it, then delete the file. Every **Sign steps** that uses this credential approves with the new
   key from then on.
5. Approve each bot again with the new key, on the import form (a browser bot on the form of its Site Login):
   1. Leave **Bot file** empty and type the bot's name. The next page shows the steps of its `active` row.
   2. Choose **Sign the approved steps again, unchanged**, leave the box empty and click **Review**: the row's steps
      go to the import as a **Step document**.
   3. Read every step on the review page. Browser steps are replayed, desktop steps go to approval as written. Steps
      that were signed as writes come back as candidates, unticked, with a sentence naming them: tick them again. The
      form cannot check those marks against the new key, so it does not tick them for you. A browser bot's optional
      groups and allowed requests are named above their boxes, not filled in: type the ones that still apply again,
      or the new version runs without them.
   4. Approve. The new row supersedes the old ones under that name as the next version. A workflow whose Run Steps
      gets the bot itself (**Steps From**: **An Approved Bot**) keeps running. One with a typed Expected Version needs
      the new number.

   Sign Steps' **Re-Sign an Approval** (the **Re-sign approvals** page of **RPA: Approve by email**) does not move
   approvals to a new key: it re-signs only approvals made on another n8n instance with the same key pair. The form
   cannot tell a row signed with the old key from a row changed in the Data Table since it was approved
   (see [An old key or an edit](#signing-and-approval)). Approve only steps you have read.
6. Once every bot runs on an approval of the new key, retire the old key where the policy lists trusted keys:
   `npx n8n-nodes-rpa keys retire <old fingerprint> --policy-file <the policy file>`. A bot still approved only with it
   stops with `script_untrusted`.
7. In n8n, remove the old key from **RPA Step Verification** → **Public Keys**, on every n8n that holds it. Without a
   list of trusted keys in the policy, this is the step that ends the old key's approvals.

If the old private key may have leaked, do not wait for step 6: after step 4, take the old key out at once with
`keys revoke <old fingerprint>` and remove it from RPA Step Verification, then approve the stopped bots again after
reading their steps.

## If the signing key is lost or changed

Every signed step list is bound to the key it was signed with. Run Steps checks it with the public keys of RPA Step
Verification (under **Public Keys**), so a new signing key alone stops no bot while RPA Step Verification still holds
the old key's public key. Every signed row stops when RPA Step Verification no longer holds that key, or when n8n's credentials are lost (for example with n8n's encryption key): Run
Steps fails `script_untrusted` and runs nothing. The same happens when workflows move to another n8n, because the Site
Login's credential ID changes.

To change a key pair you still have, follow [Rotate the signing key](#rotate-the-signing-key). The setup command's
`--replace-signing-key` is for two other cases only: a key that is lost, alone or with n8n's credentials, and an RPA
Step Signing credential that still holds a shared key of release 0.2, which no longer signs (Sign Steps refuses it
with a configuration error that names this command). Bots approved with such a key are approved again. For either:

1. Make a new key: run the setup command again with `--replace-signing-key`, the way you ran it first, and type
   `REPLACE` when it asks. In the compose stack that needs no API key:
   `docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --replace-signing-key`
   ([desktop bot guide](../guides/desktop-bot.md#2-set-up-n8n-with-one-command)). With an API key, at a terminal:
   `npx n8n-nodes-rpa@<version> setup --replace-signing-key`, with the version of the RPA node in your n8n. It puts a new key pair in the **RPA Step Signing** credential and never prints its private key. When
   **RPA Step Verification** exists already, it prints the new public key to add there (it never changes that
   credential's public keys). When a **Run steps** node still holds RPA Step Signing, it lists those nodes before you
   type `REPLACE` and, with an API key, puts RPA Step Verification in place of RPA Step Signing on each of them before
   the new key is written, as `check layout --fix` does, so no workflow that runs bots holds the new private key.
   Without an API key it names those nodes and stops before it changes anything: run it with `--api-key`. By hand
   instead, do steps 1 to 4 of
   [Rotate the signing key](#rotate-the-signing-key): `keys rotate` does not need the old key.
2. When the instance policy lists trusted keys, trust the new key with the `keys trust` line the command printed.
3. Approve each bot again with the new key, on the import form, as step 5 of
   [Rotate the signing key](#rotate-the-signing-key) says. With only the private key lost, the bots keep running
   meanwhile; once each runs on a new approval, retire the old key (steps 6 and 7 there).

There is no copy of the private key to keep: it is only in RPA Step Signing, the setup command never prints it, and the
file `keys rotate --out` writes is deleted once pasted. n8n's own backup protects it, n8n's database with its
encryption key kept apart from it, or in the compose stack the whole `n8n_data` volume, which holds both and is
protected like the key ([Backup and restore](backup-and-restore.md)): without that backup, a lost n8n
means a new key pair and every bot approved again. A lost private key alone stops approving, not running: make a new key
pair (step 1) and approve new versions with it; a bot approved with the old key runs while RPA Step Verification holds
its public key.

## Desktop runs

A browser run is held to a list of allowed sites on every request. A desktop app talks to its own back ends, which
the runner cannot filter. What holds is the runner's local policy on the Windows machine
(`C:\ProgramData\RPA Runner\policy.json`, which only administrators can change): the allowed apps, the write controls,
the gated keys and the export folder. n8n cannot switch it off.

- The runner starts only the apps its policy lists, at the path the policy names. An app without a pinned hash
  (`sha256`) must sit where only administrators can change it, its folder and every folder above it, as a helper
  program must: otherwise someone else could replace it and it would run in the bot user's session. An app with a
  pinned hash is checked against it at every launch.
- A step marked `"write": true` may use a write control or gated key. The runner refuses those without the mark. The
  recorder's **Allow this app…** proposes, with the app, the clicked buttons that the review page ticks as writes and
  that have an automation id, except a dialog's standard buttons (ids 1 to 11) and any key; the administrator's one
  answer applies both. Until an app's write controls and keys are in the policy, the runner gates no write in it.
- A `read` of a password or credential-like field is refused, and a `readTable` returns the cells of password fields
  and of credential-like fields or columns empty, naming those columns in `hiddenColumns`: the runner never sends their
  values or their lengths. A row target (a grid row named by a column's value) may not look in such a column: it is
  refused before any row is read, or at a hidden cell anywhere in the column, so no step can find out a hidden value
  by trying values. A read of such a cell of the row is refused too. The value a row target compares is in no message
  and no log.
- The runner empties the clipboard of the bot user's session before each run and when each run ends, however it
  ends, so a run does not find what an earlier run copied.
- Whoever holds the key that reaches a machine can do whatever a marked write could do in the allowed apps, and so
  whatever Windows lets the bot user do: an allowed app can start other programs (through its file dialogs, for
  example), which run as the bot user although the runner acts in none of their windows. Keep the bot user's rights to
  what its bots need, and protect each key as you would the n8n instance:
  - **The RPA Desktop Runner credential** (the direct connection): the runner's token and certificate fingerprint, for
    one machine.
  - **The RPA Control credential's client key** (`rpa_ck_…`): every machine of the pools it names. On RPA Control,
    `control key create` gives it pools (`--pools`) and an optional expiry (`--expires`). On RPA Queue, `--queues` makes a
    key for work queues instead, for the RPA Queue credential. A
    key reaches no pool and no queue it does not name; a key with queues only reaches no machine. `--audit` makes an
    audit key instead: it reaches no pool or queue and only posts the RPA node's audit events (`POST /v1/audit`), and
    each service refuses a key for pools or queues there. `--read-only --pools …` makes a read-only key: it opens no
    run, reaches no queue and only reads the machines and the capacity of its pools (`GET /v1/machines`,
    `GET /v1/pools`). The credential stores the key with RPA Control's address
    (`rpa_ck_…@host`) and sends it to that address only; RPA Control keeps only the SHA-256 of each of its values.
    `control key rotate` adds a second value, which keeps the key's expiry unless `--expires` is given, and
    `control key revoke` ends a value or the key at once
    ([Admin API](../../images/control/README.md#admin-api)).
  - **The machine key**, on each machine that dials out to RPA Control: an ECDSA P-256 key in the Windows machine key
    store, made not exportable and usable by SYSTEM only (the RPA Supervisor). The machine signs its enrollment and every
    connection with it. A local administrator can still use it. `control revoke <name>` refuses the machine and its key
    for good.
  - **The enrollment token** (`rpa_et_…`): whoever holds it can enroll a machine into its one pool, and that machine is
    then given the pool's runs, with the values they send, unless `RPA_CONTROL_APPROVE_NEW_MACHINES=1` keeps it
    `pending` until an admin approves it. It has 1 to 500 uses (1 by default) and lasts 1 to 168 hours (24 by
    default); RPA Control keeps only its SHA-256, and `control token revoke <id>` ends it at once
    ([Enrollment](../../images/control/README.md#enrollment)).
  - **RPA Queue**, the image that holds the work queues, takes no enrollment and no machine or worker connection, and
    makes no enrollment token, no key for pools and no read-only key, even for the admin key. Its client keys reach
    their queues and nothing else
    ([Machine side off](../../images/control/README.md#machine-side-off)). Which of the two an image is, is fixed when
    it is built (a file root owns, mode 0444): no setting, flag or database row turns RPA Queue into RPA Control.
    RPA Queue reads only `RPA_QUEUE_` settings and RPA Control only `RPA_CONTROL_` ones, and each refuses to start with
    the other's, so a setting meant for one never reaches the other. Give each its own admin key, database, secrets and
    console application: each refuses a database the other migrated first, since on one database the client keys and
    console sessions of one would be valid at the other.
  - **RPA Control has no work queues** and makes no client key that reaches one, even for the admin key or a command
    in its container: a key made on RPA Control reaches machines, and a key made on RPA Queue reaches queues
    ([Two images](../../images/control/README.md#two-images)). Its service listener answers the queue paths as paths
    that do not exist, before it reads the request or looks a key up.
- The installer adds the browser beside the runner only with `-WithBrowser`. With it, whoever holds the browser token
  acts as the bot user through the browser, which the runner's policy does not limit. Add it only when your bots need a
  browser on that machine. The [Windows guide](../install/windows.md#who-can-reach-the-ports) says more.
- **Failure evidence.** A failed desktop step returns, with the failed item, a picture of the app's windows and the
  list of its controls as text ([Failure evidence](errors.md#failure-evidence-of-a-desktop-run)). The runner makes the
  picture inside the bot user's session, of the windows of the app the run started only, with the same masking as AI
  repair's screenshots below: black boxes over every password or credential-like field, every control the run typed
  into, and every control that shows a secret variable's value or a value the run typed or read from the clipboard;
  when it cannot cover all of them, there is no picture, only the list. Unsigned steps with RPA Secret Variables get
  the list only: their secret values never go to the runner, which needs them to cover them. The list hides the same
  values. Not masked,
  and so visible to anyone who can read the execution: everything else the app shows in its own windows, such as
  other records in a grid, names, amounts and messages; a value of 3 characters or fewer that the run typed, in the
  list and wherever the app shows it outside the field it was typed into; and, in the picture only, text drawn without UI Automation (inside images, controls drawn by hand) or shown encoded or split
  across controls. The evidence stays in n8n's own binary data store with the execution until n8n prunes it (n8n's
  settings for saving and pruning executions decide). Anyone who can open the workflow's executions can read it, and
  so can any node fed from the RPA node's error output; the **RPA: Operations** mail never attaches or quotes it, and
  the `bot.run` audit event says only that it was returned. Nothing of it goes to a chat model. The instance policy's
  `desktop.evidence: "off"` turns it off for every bot ([Instance policy](instance-policy.md)).
- **AI repair of desktop steps** looks at the app through UI Automation (names, types, ids; typed values, secrets
  and clipboard texts masked) and, only when someone turned screenshots on, through screenshots. A screenshot goes only
  when the node's **Show the Model Screenshots** is on (off by default), the approval allows **Pictures** and the instance policy's `ai` is not
  `"text"` or `"off"`. Ordinary app data on the window, such as grid values, goes to the chat model's provider in
  both. What a screenshot holds and what the runner does before it leaves the Windows machine:
  - Only the windows of the app the run started (and of the processes it started), each drawn from its own content,
    on black: never the desktop, and never a window of another program, even one in front of the app. A window that
    holds a window of another program gives no screenshot.
  - Black boxes, not blur, over every password or credential-like field, every control the run typed into (found
    again by its id if the app recreates it), and every control whose name, value, document text or accessible name
    or value contains a value the engine masks (every secret variable value, typed in this run or not, the runner's
    token, every variable value of 4 characters or more the run typed, the latest 64 texts it typed, every text of 4
    characters or more it read from the clipboard), compared without case. So with each look every value of the attached RPA Secret Variables
    credential goes to the runner, including values this run never types, so that it can cover them; the runner keeps
    them for that look only and never logs them. The step-signing key and the RPA Control client key never go to the runner. A control whose value
    cannot be read is covered while there are values to look for, and a box the runner would draw outside its
    control's own window, or where UI Automation and the window manager disagree about a control with its own window,
    means no screenshot. The runner looks for these controls in every window before and
    after it takes the picture and covers both. An element whose text it cannot read is covered whole.
  - No screenshot for that look, and a line in the conversation saying why, when the runner cannot tell where such a
    control is, cannot read a window through UI Automation, a window moved or changed size meanwhile, Windows scales
    a window's drawing for its display, a window title contains such a value, there are more than 5,000 elements to
    check, or there are more masked values than the runner looks for (64).
  - Text drawn without UI Automation telling the runner (inside an image, or a control drawn by hand) cannot be
    checked, and neither can a typed value of 3 characters or fewer, or a value the app shows encoded or split
    across controls. Such text reaches the provider when the app shows it. Turn the option off for apps that show secrets that way.
  - Screenshots go to the chat model only: never to an output, the transcript, a log or the run's row. The runner
    logs only their size. n8n's chat model sub-node records what it was sent in the execution's data, as it does for
    every model call; there a screenshot appears as `[image]`, without its pixels (checked with n8n 2.45's Anthropic
    Chat Model).
  - A look that takes longer than 12 seconds to check gives no screenshot; the repair goes on with the text view.
  Before approval it acts only in two runner modes, both refused on a declared write
  control and on anything whose name or id reads like a write (save, post, submit, confirm, ok and the like) or like
  delete, cancel, reject or sign out, with invisible characters and look-alike letters read through:
  - repair mode opens menus and selects tabs, list and tree items (never a combo box item), reads text, and presses
    Escape only while a menu is open; it never moves the focus;
  - probe mode clicks a control the repair chose, once in the repair and once more when the proof replays the repaired
    steps: only a button, menu item, link, tab, list or tree item, in a window whose title and text have no write word,
    at most 12 probe clicks in each run (the repair's and the proof's). It also judges the controls'
    structure (see the write words below for other languages). A command is a link, a split button, or a button or menu item that does not open a
    submenu and whose label does not end in an ellipsis (...). Probe mode clicks no command in a dialog (a window with an owner, or a
    Win32 dialog such as a message box), because a dialog's buttons answer whatever it asks. Until the policy lists
    at least one write control of the app, it clicks no command anywhere. Once one is listed, it may click any command
    the policy does not list, so a partial list is not enough: it must hold every control that changes data. It never
    clicks a command whose name has no letter, such as an icon-only button (a trash can, a send arrow), since there are no
    words to read: list it under the policy's write controls if it writes, or approve a step that clicks it.
  A step that would type, choose, check or press another key on a new control is never run before approval, nor is a
  declared write step, a step the review page flags as a candidate write (a click on a control with a write word, or
  any key that is not plain navigation: Tab, arrows, Home, End, PageUp, PageDown, Escape), or anything after one. The exception is signing in, right after a step that types a
  secret variable in a window whose exact title says sign in, log in, login or logon: Enter in that same field, or a
  click on its button named Sign in, Log in, Login or Logon, and only while that window shows no control that reads
  like a write or a destructive action. Enter with no target, OK and Submit are never exempt. AI repair never
  changes a declared write step and never moves a step that types a secret variable. The proof starts the app again
  and replays the steps up to that point. Its claims are the runner's, as for browser evidence (accepted risks below).
  Write words exist for English, German, French, Spanish and Japanese. For an application in
  any other language, list every one of its write controls in the policy: AI repair may otherwise click an unlisted one
  twice before approval (in the repair and again in its proof). The words are one file (`packages/engine/src/policy/language-words.json`) that the engine, the
  runner and the recorder read; each runs the same shared test cases, so none can read a word differently. Its `about`
  text describes the matching. A word is a write only as a whole word (Gespeichert and Postfach are not), a digit
  after it does not stop it (`btnSave2`), and the German, French and Spanish verbs for "update" (aktualisieren,
  actualiser, actualizar), which also mean "refresh", stay writes. A Japanese word in a window's title or static text
  counts only where it is used as an action (登録しますか, not 登録日); in a control's own name it counts anywhere. A name
  or id longer than 1,024 characters, and a window title or one static text longer than 16,384, is too long to read and
  is refused as a write. A button named with a word the lists miss ("Verarbeiten", "Process batch") catches nothing:
  then the structure is what is left. Repair mode only opens menus and selects, and probe mode clicks a command only
  outside a dialog, in an app whose policy lists write controls.
  List all of an app's write controls in the runner's policy before you turn on AI repair, whatever their labels and
  including those the recording never clicked: a command outside a dialog that the policy does not list and whose name
  has a letter but no write word is clicked twice before approval (in the repair and again in its proof). Listing only buttons such as Save, Post or Submit protects nothing
  new (their words already stop probe mode) and removes the one rule that guarded the others, such as "Process" or
  "Close period".
- In the mode where nobody is signed in, the machine dials out to RPA Control, and the supervisor listens on no
  address. It signs the bot user in for two reasons only: a run RPA Control opens on a data channel, and the
  installer's first sign-in. The runner listens on `127.0.0.1` only. The installer asks for the first sign-in through
  named events that SYSTEM owns, that only SYSTEM and Administrators may open (the bot user cannot), and that the
  service and the installer use only with exactly that owner and access list. For that first sign-in the supervisor
  reaches the runner as for a run, on `127.0.0.1` with the pinned certificate and the token, and closes the connection
  at once. Nothing new listens for it. RPA's own programs listen for nothing from the network, Windows' Remote Desktop
  service is on because the sign-in uses it from the machine to itself, and the machine's firewall decides whether port
  3389 can be reached from the network: the installer opens no rule for it. The Remote Desktop client the supervisor
  runs for the sign-in turns off what it does not use: the redirection of the clipboard, drives, printers, ports,
  smart cards, Plug and Play and point of service devices, sound, audio input and, where the client has it, location. A direct install is for a signed-in bot
  user: there the runner and the browser listen themselves and check their token inside TLS.

## Post-quantum cryptography

Traffic recorded today could be decrypted later by a quantum computer large enough to break today's key exchanges.
TLS 1.3 with a hybrid ML-KEM key exchange protects against that: the group combines ML-KEM (FIPS 203) with a classical
key exchange, and the connection's keys stay secret as long as either of the two holds. OpenSSL has the hybrid groups
`X25519MLKEM768`, `SecP256r1MLKEM768` and `SecP384r1MLKEM1024` from version 3.5, which Node.js carries from 22.20 (24.5
on Node.js 24). Both ends of a connection must have a hybrid group for the connection to use one, and TLS 1.2 has
none. This product does not claim conformance to CNSA 2.0.

### Key exchange, connection by connection

| Connection | Post-quantum when | How to check |
|---|---|---|
| n8n to RPA Control or RPA Queue: the RPA node's runs, its credential tests, List Machines and the work queue calls, with TLS served by the service | n8n runs on Node.js 22.20 or later (24.5 or later on Node.js 24). RPA Control and RPA Queue offer `X25519MLKEM768` first (the Node.js of their image has the hybrid groups), and so does n8n. | The RPA Control and RPA Queue credential tests end with the key exchange of the connection that carried the client key, for example `Key exchange: X25519MLKEM768 (post-quantum).` or `Key exchange: X25519 (not post-quantum).` n8n on Node.js 24.19 or later names every group. n8n on Node.js 22 names classical groups only: for a TLS 1.3 connection whose group it does not name, the test ends with `Key exchange: not named by this Node.js version (Node.js 22 names classical groups only; Node.js 24.19 or later names every group).` To be sure, use `RPA_CONTROL_TLS_POST_QUANTUM=require` or `RPA_QUEUE_TLS_POST_QUANTUM=require` (below). |
| A Windows machine to RPA Control | The machine's connections use Windows' own TLS, which offers a hybrid ML-KEM group only on the Windows builds Microsoft lists ([Windows 11 24H2 or later and Windows Server 2025](https://learn.microsoft.com/en-us/windows/win32/secauthn/tls-supported-groups-in-windows-11-24h2-and-later)), and only after an administrator turned the groups on: they are off by default ([Windows fleet, Post-quantum key exchange](../install/windows-fleet.md#post-quantum-key-exchange)). Windows Server 2019 has no TLS 1.3 at all. | On the machine, `rpa status` says `Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)` or `off, or this Windows build does not have it`. With `RPA_CONTROL_TLS_POST_QUANTUM=require`, RPA Control refuses every machine that does not use a hybrid group, so a machine that connects uses one. |
| RPA Control behind a load balancer or an ingress that ends TLS (and the console behind your TLS proxy) | That proxy's TLS settings decide. Between the proxy and RPA Control the traffic is plain HTTP on your network, except to the console when the service has its own certificate: then the admin listener serves HTTPS to the proxy (the admin listener's row below). On AWS with the `aws-ecs-control` module and `type = "application"`, the listener's `load_balancer.ssl_policy` decides; the module's default, `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09`, accepts TLS 1.3 and 1.2 and offers the hybrid groups on TLS 1.3, and `ELBSecurityPolicy-TLS13-1-3-PQ-2025-09` accepts TLS 1.3 only ([module README, Post-quantum key exchange](../../deploy/terraform/modules/aws-ecs-control/README.md#post-quantum-key-exchange)). With `type = "network"`, TLS passes through to RPA Control and the rows above apply. An ingress controller offers what its TLS library and its settings offer (for ingress-nginx, the OpenSSL it is built with and its `ssl-ecdh-curve` option). | The credential test, as above: it names what n8n and the proxy agreed. `RPA_CONTROL_TLS_POST_QUANTUM=require` cannot be used here: RPA Control refuses to start with it when it does not serve TLS itself. |
| n8n to the browser service | With TLS on the browser gate (`wss://`: `BROWSER_GATE_TLS_KEY_FILE` and `BROWSER_GATE_TLS_CERT_FILE`, `tls.existingSecret` in the Helm chart, the TLS secrets of the ECS module, or the browser on a Windows machine), the gate is a Node.js server with Node's default groups and n8n offers `X25519MLKEM768` first: post-quantum when both run Node.js 22.20 or later (24.5 or later on Node.js 24). The metrics port then serves TLS with the same certificate. Without a certificate the address is `ws://`: no TLS at all, so that traffic, the token included, is not encrypted, post-quantum or otherwise. That is acceptable only on one host's own container network, as in the Compose stack ([Kubernetes](../deploy/kubernetes.md#4-create-the-token-secret), [Amazon ECS](../deploy/aws-ecs.md#4-the-token-secret)). | No test names it. |
| n8n to a Windows runner directly (`-AllowFrom`) | The runner serves TLS with Windows' own TLS: post-quantum only where Windows has the groups and an administrator turned them on, as for a Windows machine above. n8n offers `X25519MLKEM768` first. | No test names it. |
| An admin host, a scraper or a proxy to the admin listener of RPA Control or RPA Queue (admin API, console, `/metrics`), and the hop between two replicas | Off the loopback, with a certificate in the service, the admin listener serves HTTPS with the default TLS settings of the image's Node.js. `RPA_CONTROL_TLS_POST_QUANTUM=require` does not apply to it. The client's TLS decides what it offers. | No test names it. |
| RPA Control to PostgreSQL | The database URL asks for TLS (`sslmode`), and the server is PostgreSQL 18 or later, built with OpenSSL 3.5 or later, with `ssl_groups` naming `X25519MLKEM768`. PostgreSQL 16 and 17 cannot. RPA Control offers the group first. The `aws-ecs-control` module's RDS database is PostgreSQL 18 with a parameter group whose `ssl_groups` is `X25519MLKEM768:X25519:prime256v1`, where RDS's own default for 18 has no ML-KEM group ([module README, Post-quantum key exchange](../../deploy/terraform/modules/aws-ecs-control/README.md#post-quantum-key-exchange)). In the Compose stack the database connection has no TLS at all: it stays on the one Compose network. | The server's settings. |
| RPA Control to the audit receiver, and the RPA node's own audit events | RPA Control offers `X25519MLKEM768` first, and so does n8n on Node.js 22.20 or later. The receiver's TLS decides. | The receiver's settings. |
| RPA Control to the identity provider (the console's sign-in) | RPA Control offers `X25519MLKEM768` first. The identity provider's TLS decides. | The provider's settings. |

To be sure for everything that reaches RPA Control's service listener, set `RPA_CONTROL_TLS_POST_QUANTUM=require` on
RPA Control (with the Helm chart, `control.tls.postQuantum: require`; in this version the `aws-ecs-control` module
cannot set it): the listener then accepts only TLS 1.3 with a hybrid ML-KEM group and refuses every other client in
the handshake ([Post-quantum key exchange](../../images/control/README.md#post-quantum-key-exchange)). Before you set
it, every Windows machine must have the groups turned on and n8n must run on Node.js 22.20 or later. RPA Queue takes
`RPA_QUEUE_TLS_POST_QUANTUM=require` the same way, with the Helm chart `queue.tls.postQuantum: require`. The
`aws-ecs-queue` module cannot set it either. The chart's probes do not use the kubelet's HTTPS request: they run the image's own health check, on
the image's Node.js, which offers the hybrid group. `require` applies to the service listener only: the admin listener keeps
the default TLS settings. The AWS network load balancer's health check is a client of AWS's: we have not tested whether it
offers a hybrid group, and if it does not, it fails.

### What is already safe against a quantum computer

A quantum computer makes a search for a key or for a hash's input at most quadratically faster (Grover's algorithm):
256 bits keep about 128 bits of strength.

- **AES-256-GCM between two replicas** (the admin requests one passes to the other): a 256-bit key. The key comes from
  RPA Control's database, so it is as safe as the connection to the database (above) and the database's backups.
- **HMAC-SHA256** (audit delivery's `X-RPA-Signature`) **and HKDF-SHA256** (the derivation of
  the replicas' keys): keyed hashes, safe as long as the key is long and random (`openssl rand -hex 32`).
- **SHA-256 hashes of 256-bit random secrets** (RPA Control keeps client keys, enrollment tokens, console sessions and
  the admin key only as these): finding a secret from its hash stays a search of about 2^128 steps.
- **scrypt** (the login fingerprints of a Site Login): salted and slow on purpose; its strength is the password's,
  against a quantum computer as today.

Where SHA-256 is used, it is not the hash size CNSA 2.0 lists (SHA-384 or SHA-512).

### What is not post-quantum in this version

- Approvals are Ed25519 signatures (`pw-steps/3`).
- Machine identity is ECDSA P-256 (`rpa-control/1`): a machine's enrollment and its answer to every challenge.
- The certificates the product makes are P-256: the runner's own certificate on a Windows machine, and the self-signed
  certificate made for the browser gate.
- Your own certificates are what your CA issues.
- Build attestations and the identity provider's tokens use what those services use.

A quantum computer large enough to break elliptic curves could forge every one of these signatures. A signature cannot
be collected today and broken later the way recorded traffic can: it matters once such a computer exists, and then
whoever has one could forge an approval, answer as a machine, or present a certificate for a name. Both formats carry
a version (`pw-steps/3`, `rpa-control/1`), so a new signature algorithm is a new version of the format.
`maxApprovalDays` in the [instance policy](instance-policy.md) bounds how long one approval is trusted.

## What crosses a network in clear

These connections can cross a network in clear:

- **A proxy that ends TLS.** Between the proxy and the service, the service listener is plain HTTP on your network:
  client keys, machine traffic and the answers cross it in clear.
- **The admin listener without a certificate in the service.** On the loopback (the default) the admin listener is
  plain HTTP, and nothing leaves the host or the pod. On any other address it serves HTTPS whenever the service has its
  certificate (`TLS_CERT_FILE` and `TLS_KEY_FILE`). Without one, as with `control.tls.mode: proxy` or behind an AWS
  application load balancer, the admin key, the console's cookie, the metrics token and the answers cross the network
  in clear between the proxy, the scraper or the admin host and the service. Keep that network to them alone
  (`networkPolicy.admin.from`, `admin_security_group_ids`).
- **The hop between two replicas** is encrypted and authenticated under a key the replicas share through the database,
  inside HTTPS when the admin listener serves it, so it does not cross in clear in either case.
- **The browser service without a certificate.** Its default `ws://` address has no TLS, and neither has its metrics
  port then: the token, the metrics token, the passwords a sign-in types and the pages cross the network between n8n,
  the scraper and the browser in clear. In a Kubernetes cluster or on Amazon ECS that is the cluster's or the VPC's
  network: give the browser service a certificate there (`tls.existingSecret` in the chart, the TLS secrets of the ECS
  module). The Compose stack's database connection has no TLS either, and stays on the one Compose network.

## Accepted risks

- **An agent connected as the owner can sign.** An agent connected through n8n's MCP as the owner can use the Step
  Signing credential, as the owner can: approval by a person is a rule it is told to keep. The guards above make a
  self-approval harder and visible, nothing more. For a layout where the agent cannot use the key, see
  [Agents and the n8n MCP](#agents-and-the-n8n-mcp).
- **The test-run and MCP refusals are tripwires, not walls.** They look at the mode of the execution Sign Steps runs
  in and at the settings of the workflow that holds it. An agent connected through the MCP as the owner can build a
  workflow that holds a Sign Steps node and turn **Available in MCP** off on it, then start it from a workflow the MCP
  can see: as a sub-workflow, which runs in `integrated` mode, as RPA: Approve by email does, or through a Webhook
  trigger, which runs in `webhook` mode, as the import form does. It signs there. The guard is then the rules the agent
  is told to keep, and what a signature leaves behind. Sign Steps itself sends no mail. With audit delivery
  configured, each signature is a `bot.approve` event that names the workflow, the execution, the node and the
  approver ([Audit events](audit-events.md)), and with `audit.required` set to `approvals` or `all` Sign Steps outputs
  no signature the receiver did not accept. The shipped templates that sign also save the version's row in
  `playwright_steps`, with its approver and time, and mail about it: **RPA: Approve by email** mails the approver for
  every version it signs (**Email signed steps**), and the import form mails the Approver Allowlist only once
  **Notify approvers** is turned on (it ships off, until an SMTP credential is picked on it). A workflow the agent
  builds saves a row or sends a mail only if it does so itself. Without audit delivery, nothing outside that
  workflow and its executions records the signature.
- **GET side effects.** A page can change something when it is opened. During AI repair and its proof, an address that
  names a destructive action (`cancel`, `delete`, `pay`, `purge`) ends the run, but an ordinary-looking address is not
  detected. The browser agent reads these words in English and, from the word file the desktop reads
  (`packages/engine/src/policy/language-words.json`), in German, French, Spanish and Japanese (`löschen`, `supprimer`,
  `eliminar`, `削除`). It refuses a control whose name, text or address has one, and such an address ends the run. A few
  of those words are English words too (`payer`, `suppression`, `remover`): on an English site a repair stops there.
- **DNS lookups.** A remote browser may look up a host name a page mentions, so the name can reach a DNS server. With
  a remote browser a name whose answer changes can lead a navigation to an address on the browser's own network
  ([Names a remote browser looks up](#names-a-remote-browser-looks-up)).
- **Data Table write access** lets someone switch a bot back to an earlier approved version. They cannot create a new
  one. Limit who can edit Data Tables in the project.
- **A page that takes over its browser.** In the browser service's container the browser runs without its own
  sandbox, as Playwright starts it in a container. A page needs a flaw in the browser to take its process over. It
  then runs as the container's user: not root, with no capabilities, on a read-only root filesystem and under the
  runtime's default seccomp profile (the chart's settings). It could reach the other sessions open in that pod and the
  files the pod holds: the browser service's token and, with TLS, its certificate's key. The chart's NetworkPolicy
  decides what the pod reaches on the network (`egress.allowedCIDRs` and `egress.exceptCIDRs`). Run each release's
  browser image, which carries the browser's own fixes. Give bots whose sign-ins must not share a pod with other bots
  a browser service of their own: a second release with its own token and its own `n8n.podSelector`. On a Windows
  machine the RPA browser runs with the browser's sandbox.
- **Secrets drawn inside images or canvas** are not detected. Closed shadow roots, canvas and images cannot be checked
  before a capture. Only text the page shows is checked, and the Site Login's user name does not count.
- **Evidence, change lists and step intents are as the run reported them.** Sign Steps recomputes the hosts, forms,
  downloads and pop-up handlers of browser steps, but a Repaired steps item from another workflow can claim evidence
  no proof produced. Approve only items from your own import and data-feed workflows, and read the steps against the
  safety flags.
- **Retries.** A submit is not idempotent: **Retry On Fail** sends it again.
- **A compromised RPA Control.** RPA Control relays each desktop run between n8n's worker and the machine. It holds no
  signing key and cannot approve a bot: Sign Steps approves in n8n, and Run Steps checks the approval in n8n before
  any step leaves it. It does read what it relays: TLS ends at RPA Control, which passes the run's messages on
  unchanged, so a compromised one sees the steps, every value a run types (secret variable values included) and the
  texts, files and screenshots the machine sends back. A machine runs what reaches it within the runner's local
  policy, as for whoever holds the RPA Desktop Runner credential ([Desktop runs](#desktop-runs)), and RPA Control's
  records of a run are its own. Keep each runner's policy narrow (the allowed apps and every write control), run RPA
  Control and its database apart from other services, and keep the RPA node's audit events, which n8n sends itself
  ([Events of the RPA node](audit-events.md#events-of-the-rpa-node)), beside RPA Control's.
- **A proxy that inspects TLS, where no CA is pinned.** A Windows machine enrolled without `-ControlCa` (`CONTROL_CA`
  in the MSI) accepts a certificate for RPA Control's name from any CA in its trusted roots, and n8n with an empty
  **CA Certificate** in the RPA Control credential one from any CA it trusts. A proxy whose CA is among them can read
  those connections (the runs, and n8n's client key) and answer in RPA Control's place, since RPA Control's answers
  to machines are authenticated by TLS only ([Errors](rpa-control-protocol.md#errors)). It does not get a machine's
  key. Pin RPA Control's CA on the machines ([Pinning RPA Control's CA](../install/windows-proxy.md#3-pinning-rpa-controls-ca))
  and in the credential's **CA Certificate**, or put RPA Control's host on the proxy's bypass list.
- **A run that waits holds a worker slot.** A run that waits for a free machine waits inside its n8n execution, up to
  **Wait for a Free Machine** (300 s by default; the field takes up to 3,600 s, but a run, its wait included, lasts
  at most 10 minutes), so while the machines are busy, waiting runs can
  take all of n8n's worker slots. One client key holds at most 100 waiting connects; the next is refused
  (`429 rate_limited`). Keep **Wait for a Free Machine** as short as your runs allow, give each team a client key of
  its own, and size n8n's workers for the runs that wait as well as those that run ([Capacity](capacity.md)).
- **The break-glass admin key.** Whoever holds RPA Control's admin key can make enrollment tokens and client keys,
  approve, release and revoke machines, and read the state of audit delivery. RPA Queue's admin key makes work queues
  and client keys for them, reads their items' payloads and results, and resolves their items in review. A machine enrolled with a token they
  made receives the runs of its pool. Its events name the key, not a person (`actor: "admin-key"`). It is off unless
  set, always expires, is taken only on the admin listener (the loopback by default), and every use is a `key.use`
  event that names the action, written before the action runs; every enrollment is a `machine.enroll` event with
  `alert: true` ([Audit events](audit-events.md#events)). Use the console with single sign-on, which names the person,
  and leave the key off; when you turn it on, give it a short expiry and alert on `key.use`. A key that reaches work
  queues only can also be made without the admin key, by a person who can run commands inside the RPA Queue
  container (`entrypoint.sh queue-key`). That is not a new right: such a person can already read the database password
  file and write any row. The command makes queues and one key for them, nothing else, and writes a
  `client-key.create` event with `actor: "container-command"`, where a row written by hand would leave none
  ([`queue-key`](../../images/control/README.md#a-key-for-work-queues-without-the-admin-key-queue-key)).
- **An audit receiver down for more than seven days.** RPA Control keeps every event in its outbox until the receiver
  accepts it, and runs go on meanwhile. After 7 days of failed delivery in a row, the events that waited that long are
  marked abandoned: they stay in the outbox for good and are not sent again, so the SIEM's copy has a gap in `seq`.
  The RPA node's events wait only in the memory of the n8n process, unless the instance policy's `audit.required`
  makes approvals or runs wait for the receiver. Two alerts watch it: the lag past an hour and abandoned events
  ([Monitoring](monitoring.md#rpacontrolauditlag)). Read abandoned events from the outbox with SQL (their
  `abandoned_at` is set; [Delivery](audit-events.md#delivery)).
