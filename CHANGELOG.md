# Changelog

All notable changes to `n8n-nodes-rpa`, the `rpa-browser` image and the Windows package. Versions follow
[Semantic Versioning](https://semver.org/); until 1.0, a minor version may change behavior. The node is released with
`v<version>` tags, the image with `browser-v<version>` tags, the Windows package with `desktop-v<version>` tags.

## Unreleased

### Fixed

- **Two runs at once with a corrected Site Login password try one login between them, also without RPA Redis.** After
  the corrected password failed too, a run that had started before that failure could still read the older breaker
  from its own copy of the workflow's static data, put it back in place of the newer one and try the same password a
  second time. The newer breaker now wins.

### Changed

- **The workflows that ship with the package have names that say what they do, and no numbers.** Required workflows keep
  `RPA:`, examples start with `RPA example:`. Their files in `templates/` are renamed to match.

  | Up to 0.2.0 | Now | File |
  |---|---|---|
  | RPA: 5 Import a bot | RPA: Import and approve a bot | `import-and-approve-a-bot.json` |
  | RPA: 3 Approve steps | RPA: Approve by email | `approve-by-email.json` |
  | RPA: 7 Agent entry | RPA: Coding agent access | `coding-agent-access.json` |
  | RPA: 6 One-time code | RPA: One-time sign-in code | `one-time-sign-in-code.json` |
  | RPA: 2 Data feed | RPA example: Scheduled bot with self-repair | `example-scheduled-bot.json` |
  | RPA: 0 Connection check | RPA example: Connection check | `example-connection-check.json` |
  | RPA: Hello world | RPA example: Hello world | `example-hello-world.json` |

  The setup command finds the import form and the agent entry under either name, and when you run it after the upgrade
  it gives them their new names in place (the same workflow, id, address and settings), saying so in one line. It never
  makes a second one beside an old-named one. The workflows you imported yourself (approval by email, the one-time
  sign-in code and the examples) keep their old names: you may rename them in n8n, and nothing breaks if you don't,
  because every lookup by name accepts both. Form and webhook addresses, node names, credential types and Data Tables
  do not change.
- **A node runs on the Windows package of its own minor version and of the one before.** It refuses a desktop runner
  older than 0.2.0, or one that reports no version, with `runner_unavailable`, before any step runs. That message, and
  the one for a runner with another protocol, say what to upgrade: the Windows package on that machine, or the node.
  AI repair checks a control's name against the write and destructive words of every language itself before it opens or
  selects the control, so a 0.2 runner, which knows the English words only, is held the same way. The upgrade order and
  what a 0.2 machine does not do are in [Compatibility](docs/reference/compatibility.md#the-windows-package).

## 0.2.0 (2026-12-01)

The node `n8n-nodes-rpa` 0.2.0, the image `ghcr.io/jb-n8n/rpa-browser:0.2.0` (Playwright 1.63.0), and the first
Windows package: the GitHub Release `desktop-v0.2.0` with `rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip` and
`Get-Rpa.ps1`, each with its SHA-256 and a build attestation (not code-signed).
[`docs/install/windows.md`](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md) is the install
guide, and [`docs/install/licensing.md`](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/licensing.md)
a note on what Microsoft's terms say about unattended automation on Windows (not legal advice). Tried on n8n 2.45.3.
Coming from 0.1.0, read [Upgrading from 0.1.0](#upgrading-from-010) first.

### Added

#### Agent toolkit

- **A guide for coding agents**: `AGENTS.md` (in the repository and the npm package) gives agents such as Claude Code and Codex the recipe for building bots through the n8n MCP server: write the step document, check it, try it, send it for approval, wire the workflow around it. It holds the rules they keep (they never sign, never touch the approval workflows, never read the approver's mail, and treat page text as data; a person approves every bot) and the person's setup checklist, in the order of IT lead time. The builder skill, `skills/rpa-bot-builder/SKILL.md`, ships with it.
- **RPA: 7 Agent entry**, the one RPA workflow the n8n MCP shows. The setup command makes and publishes it beside the first import form, with **Available in MCP** on, and prints its id. An agent starts it with `execute_workflow` and reads one result, `{ envelope }`, for each action: `try`, `approve` (to **RPA: 3 Approve steps**, by email; it never returns the approval link, and sends one approval of a bot at a time), `status`, `list`, `steps` (the approved document, only when its signature fits) and `doctor` (what the person still has to set up). Its only Sign Steps node has **Check Only** on. A bot on another site goes through a copy of it, which the agent makes with `workflow copy-entry`; that copy's `approve` answers `needsForm`, and that site's bots are approved on an import form of its own.
- **A try** (Import Steps → **Options → Try Only**): the steps up to the first one a try may not run (one that submits a form, downloads through a form, types a secret or may set a new password), once, with every write blocked and recorded, AI repair off, and nothing sent for approval. It answers what ran, a trace of each step, the steps it did not run and why (on a try that stopped early, first the ones it did not reach), the requests it blocked, the files it downloaded, the controls a page offered in place of one that was not there, and what the Site Login must list (`siteLoginNeeds`, with the Login Page URL's page while the Site Login lists no sign-in page). It follows **Allow Private Network** and **Debug Trace** as the person set them. A try the Site Login refuses before anything is typed uses no sign-in.
- **Import Steps → Options → Sign-Ins Per Hour** limits how often one account signs in an hour, successful sign-ins included (10 on the agent entry), kept beside the login breaker (in Redis when the node shares it across workers).
- **The `n8n-nodes-rpa` command** gains offline subcommands: `steps check <file>` (every problem with its step, field and level, and how far a try runs the steps), `explain <file | ->` (a failed run from `get_workflow_execution` or the run log, as data: the code, the step, what the page showed instead, the fix, and whether the agent or the person acts), `guide` (prints `AGENTS.md`; `--skill` the skill, `--steps` the step reference, `--schema` the step schema, with no web access), `workflow new --pattern <name> --bot <name>` (a ready-to-fill workflow that runs an approved bot), `workflow copy-entry` (Workflow SDK code for a copy of the agent entry on another Site Login, with every node and every credential slot bound), `site-login sheet [--from <try result>]` (every RPA Site Login field with what to fill in) and `help`. With `--json` each prints one JSON object (`ok`, `command`, `data` or `error` with `decidedBy`); exit 0 ok, 1 usage, 2 problems in the input, 4 a failed run explained. Run them at the node's version: `npx n8n-nodes-rpa@<version> <command>`.
- **Workflow patterns** for `workflow new`, as Workflow SDK code for the MCP's `create_workflow_from_code` or as workflow JSON: `one-bot-schedule`, `many-logins-code-export` (many logins in turn, with the One-Time Code Workflow, optional exports and each file written to disk), `desktop-bot` and `bot-with-repair`. Each runs only the approved row, signs nothing and holds no secret.
- **The error catalogue**, `dist/error-catalogue.json` in the package: every error code with its causes, the fix, who acts on it (`decidedBy`: agent or person) and a link to the errors reference at the version's tag. `explain` reads it.
- **The step schema covers desktop step documents too** (`dist/schema/steps.schema.json`).

#### Windows desktop bots

- **Desktop steps** (`"surface": "desktop"`): Run Steps drives a Windows app through the RPA desktop runner, with the new **RPA Desktop Runner** credential. UI Automation locators, and the verbs `click`, `doubleClick`, `fill`, `select`, `check`, `waitFor`, `read` (also of the clipboard), `key` and `expectFile` (a file the app saved, returned to n8n like a download). They are signed and approved like browser steps, with the steps that save, post or submit marked as writes.
- **The Windows package**: the desktop runner (`RpaRunner.exe`, TLS and a token), the policy tool (`RpaPolicy.exe`), the **RPA Recorder**, the **RPA Supervisor** service and the ERP Demo sample app, for Windows Server 2019 or later (Windows 10 1809 and 11 with automatic sign-in or a person signed in).
- **Install in one command**: `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` downloads the package, checks its SHA-256 (and its build attestation where the GitHub CLI is signed in), unpacks it under `C:\Program Files\RPA package\<version>` and runs the installer, which lists what it changes and asks for `YES`.
- **The installer's ending** says what is installed and the one thing to do next. Where everything is, and the steps that ran, go to `install.log` in the install folder. After an unattended install at a console it asks whether to show the Connection Line with its token.
- **Nobody signed in**: on Windows Server a new bot user is unattended by default (`-Unattended`). The RPA Supervisor signs the bot user in when n8n connects and out after it. `-AutoSignIn` and signing in by hand are the other modes.
- **A local policy** on the Windows machine, which only administrators change, lists the apps the runner may start and the buttons and keys that count as writes. The policy tool shows a change in plain lines and applies it after an administrator says yes.
- **The RPA Recorder** records a person's work in a Windows app as steps, asks after **Finish** which values change from run to run, and saves to `Documents\RPA recordings`. **Allow this app…** allows the app and protects the buttons the recording clicked that save, post or submit, in one question; for an app allowed before, the question says that bots approved earlier stop at those buttons unless that step was ticked as a write. **Open the import form** opens n8n's form with the recording's path on the clipboard. The recorder does not read password boxes, uploads nothing and holds no login. Tried on WinForms and Win32 apps.
- **The `rpa` command** (`C:\Program Files\RPA Runner\rpa.cmd`): `rpa connection [-ShowTokens] [-Address …]` prints the **Connection Line**, one line with the address, token and fingerprint that n8n needs; `rpa status`; `rpa policy apply <file>`.
- **The Connection Line's address**: without `-Address`, the one this machine has on its route to n8n when `-AllowFrom` names one address, else the computer's name. Behind a NAT the installer asks once for the name or address n8n can reach, and `rpa connection` and upgrades keep it.
- **A browser on the Windows machine**, only with `-WithBrowser`: Chromium behind a token gate with its own certificate, in the second zip. Adding or removing it lists what changes and asks for `YES`; an upgrade keeps it or its absence.
- **Third-party notices** in each zip: its section of `THIRD-PARTY-NOTICES.md` and the licence texts of what it ships, copied from the components by the build. Playwright's FFmpeg build is not shipped: nothing in RPA records video.
- **The desktop test bed**: `deploy/terraform/modules/aws-ec2-desktop-runner` runs the package on a Windows Server 2022 VM on EC2.

#### AI repair

- **Desktop steps repair themselves**: with a chat model on the Model input, **AI Repair** on and a **Goal**, Run Steps repairs signed desktop steps when a step no longer finds its control (a button renamed, a command moved to another menu, a new dialog in the way). The model sees the app's window as UI Automation describes it, with typed values and secrets masked, and, with **Options → Show the Model Screenshots** (on by default), a screenshot of the run's own windows, in which the runner covers password fields, typed values, secret variables and clipboard texts with black boxes. Before approval the repair only opens menus, selects tabs and list items, reads, and clicks buttons and items whose names read like neither a write nor a destructive action (the words are English). Whatever the app's language, it clicks no command in a dialog, and none at all until the runner's policy lists a write control of the app. It never runs a declared write step, never changes one and never moves a step that types a secret variable. The repaired steps are proved in a fresh start of the app and come to **RPA: 3 Approve steps** whole, as the next version. Tried on the ERP Demo sample app.
- **A failed repair does not try again** for the same steps: the next runs fail as without AI Repair and say so, until a new version is approved, the **Goal** changes or **Options → AI Repair Reset Key** gets a new value.
- **Steps that AI repair cannot repair run without it**: with several download steps, a download in `paginate`, or a download and an `extract`, the steps run with AI Repair on, but a drift fails `drift_detected` with the reason, each result says why in `repairOff`, and `steps check` warns.
- **A repair that goes in circles stops early** (`incomplete`: `the repair went in circles`), and a repair that fails after a chat model call says how many calls and tokens it used. The error item carries `llmCalls` beside `llmTokens`.
- **The repair's approval emails** (template 3) list every step of the repaired bot as a sentence, and say what changed compared with the approved version. They compare only with a version whose signature fits (the new **Check the approved version** node); without one they say that every step must be read. A description the chat model wrote reads `the AI describes it as`, on the import form's review page too.

#### Set up, import and approve

- **The setup command**, `n8n-nodes-rpa setup` (the package's bin): it makes the **RPA Step Signing** key, with a Connection Line the **RPA Desktop Runner** credential, and imports and publishes **RPA: 5 Import a bot** at `/form/rpa-import` (an address with an id when another form has that one). Run where n8n runs, as n8n's user, it needs no API key: it works through n8n's own command line, after checking that it reaches the running n8n's database. Elsewhere, or with `--api-key`, it uses n8n's public API and an API key. Run again, it fills only what is empty on a form it finds (the RPA Desktop Runner, the RPA Browser, the Site Login, Allow Private Network), never replaces what is set, and with `--browser-url` and an API key replaces only the address and token of an RPA Browser you have, keeping its other settings, when you answer `y` at a terminal and the new ones pass the node's own test (where it cannot run, after a second `y`). Its last lines say what the run changed, on the form and on the agent entry.
- **Setup options**: `--approver`, `--form-login basic` (a user name and password instead of n8n's sign-in), `--site-login <name>` and `--allow-private-network` for **Import steps** and **Sign steps**, `--sample-site` (a Site Login for the compose stack's sample site), `--windows` (asks for a Windows machine's Connection Line), `--code-workflow <name>` for the One-Time Code Workflow on **Import steps** and on the agent entry's **Try steps** and **Import for approval** (picked by its name, as a typed value; one set already is replaced, and the command says so), `--desktop-runner <name>`, `--signing-key <name>` when your project has several RPA Step Signing credentials, `--new-workflow --site-login <name>` for a second form, that Site Login's own, at an address of its own, and `--verbose` for every step it takes. Brought up to date, a form keeps its One-Time Code Workflow.
- **Setup run again** reuses what your project owns (its RPA Step Signing and RPA Browser whatever their names), asks before it replaces a Connection Line, lists how a form it made, or RPA 0.1.0 made, differs from this version's template and asks `Update this form to this version? (y/N)`. It tests a Windows machine's Connection Line before it uses it and offers to correct one that fails. A line for a machine your project has no credential for asks whether it is another machine, which gets a credential of its own. It ends by saying whether the Windows machine is connected (through n8n's command line only a line given to this run can be tested, and the command says so), and with what to do next, the form's address last.
- **Approve on the import form**: **RPA: 5 Import a bot** opens with n8n's sign-in, shows each imported step list on a review page and signs what you approve, recording the n8n user who approved, who must be on **Sign steps → Approver Allowlist**. Approval by email (template 3) stays an option for a second person (`approval` in the template's **Settings**).
- **The review page** shows each step as a sentence built from the step itself (its action, target and value), the author's description beside it (grey, or red when it names another action, another site or a value the step does not hold), the Site Login it signs for, a mark on a step that finds its control by its row or place, and the steps that save, post or submit as tick boxes.
- **Every import ends in a workflow that runs the bot**, for every source: a UiPath project, a Chrome Recorder export, Playwright code, an RPA recording or a step document (steps you wrote). **Import Steps** works out the source from the file. Its test run also proves step lists that download several checked files or take a screenshot.
- **The workflow the form hands over** is named after the bot, has its RPA credentials picked (by name and id, never a value), reads the active steps from `playwright_steps` each run, writes a run log row to `playwright_runs` (with the code, message, guidance, returned file and account), ends a failed run as failed so an Error Workflow runs (its message gives the first failure, then how many more failed and their codes), names the form that made it, and says in its notes what to set. For a bot that types a secret, it picks the **RPA Secret Variables** credential by its name, and the last page and the notes say what goes into it. From a Site Login's own form (**Import Steps → Options → Hand Over a Place for Accounts**), it reads the accounts from a Data Table before each run.
- **Change an approved bot, or sign it again**, on its form: leave **Bot file** empty and type the bot's name, then choose **Sign the approved steps again, unchanged**, **Change values** (a page of fields, one per value the steps type, choose or open, and per name a browser step finds its control by, up to 80) or **Change the steps as JSON**. The review page lists what changed (old → new values, steps added, removed and moved) and warns when the approved version's signature does not fit this form's key and Site Login. The change, values, question and review pages wait 10 minutes for an answer, and say so.
- **Versions**: an approved change is the next version (the review page and the last page say `version 2, replacing version 1`), a version number is used once, one approval per version signs, and two approvals at the same moment leave the last one running. A file uploaded under a running bot's name is its next version too.
- **A UiPath project's values become start values** of the generated workflow (never a secret, a password-like name or a Site Login value), and UiPath imports walk Retry Scope, Try Catch, While, Switch, Flowchart and State Machine bodies.
- **Sample bots** for the sample site ([docs/samples](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/samples)), and guides for a first browser bot, a first desktop bot, recording, moving a bot and [one bot with many accounts](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/many-accounts.md).

#### In the node

- **RPA node version 2**: a new node starts with **Runs On** at **A browser** (four credential slots on Run Steps), shows RPA Redis only with **Share Login Breaker Across Workers (RPA Redis)** on, and has Signature and Approved By on its Settings tab. A saved version 1 node keeps version 1 and shows, keeps and runs what it did. The templates and the generated workflows use version 2.
- **Runs On** on Run Steps and Import Steps chooses which credential slots the node shows: **A browser**, **A Windows desktop app**, or **Browser and desktop apps** (version 1's default).
- **RPA Secret Variables**, a credential for passwords and other secrets that steps type as `{{var.name}}`: masked everywhere, typed only by signed steps, and, with **May Be Typed Into** filled, only into the apps and site hosts it lists.
- **New browser steps and options**: `press`, `hover`, a `click` with `modifiers`, `when` on a hidden element or a variable, `fill.secret`, a `select` of several values, `{{var.name}}` in a locator's name or text (not in a step that writes or signs in), and a `signIn` that sets a new password the site forces (`changePassword`, error code `password_change_failed`), also behind a link (`via`), and signs in again with it (`signInAgain`).
- **One-time code from a workflow**: a sign-in's `totp` with `"source": "workflow"` types the code that **Options → One-Time Code Workflow** returns (for a code from an email or an app); `totp.via` and `totp.check` click through a factor choice and tick boxes such as "Trust this browser". The code workflow gets `requestedAt` and `account`, the Site Login's user name (never a secret). After a rejected code it asks once for a new one, and never types the rejected code again; a run that ends on a refused code opens the login breaker for that account, as `login_failed` does (no code at all, such as a timeout, does not). The review page says such a sign-in takes its code from the One-Time Code Workflow.
- **Template RPA: 6 One-time code** gets the code from an email, an authenticator app on the Windows machine, or a person (its form is at `/form/rpa-one-time-code`). From an email it takes only a mail from an address listed in `sender` (compared whole, never the display name) that came after the sign-in asked (less `clockSkewSeconds`, 5), is for this login (`mailFor`: the user name in the mail or the address it goes to) and was not used before (remembered by its id); with two such mails of different codes it takes none and stops, so a shared mailbox cannot hand one login another login's code.
- **One Site Login, many accounts**: with the username as an expression on the items, the login breaker, the run lock and the block after a password change are kept per account, and a run's item carries `account`, the user name it signed in with (never the password).
- **A control that is not there says what the page shows instead**, for a step that acts on it and for a wait that never sees it: the message lists the page's visible links and buttons, or its fields, nearest in name first, and the error item carries them in `details.missingControls`.
- **A failed run keeps the files it downloaded** before the failure, when it fails `drift_detected`, `not_found`, `site_down` or `incomplete`: on the error item, under the binary names a successful run uses, and listed in `details.files`.
- **Sign Steps**: **Approver** can be **Who Signed In to n8n on the Approval Form**; **Approved By** may be empty when the Approver Allowlist holds one address; **Check Only** checks an approved version's signature without signing.
- **The RPA Browser credential**: **Certificate Fingerprint (SHA-256)** for a `wss://` browser server with a self-signed certificate (checked before the token is sent), and a **Connection Line** field. The `rpa-browser` image's gate can serve TLS, read its token from a file and listen on a chosen address: the 0.1.0 image does not read these settings.
- **Optional groups**: one sign-in serves several exports, and a run skips the ones an account does not need. On the review page the approver writes `9-14 exportSales`; those steps are signed with `"runIf"` and run only when the run variable `exportSales` is `true` (any case, spaces trimmed). `false` or no value skips them, and the Data output's `skippedGroups` says which and why; any other value is a configuration error before the browser opens that points at **Options → Variables**. A variable condition (`when`) on a step with an allowed request is refused. A group never holds the sign-in, and a group that holds a check may not come before a write. Browser steps only.
- **Requests found on the test run, allowed on the review page**: the import's test run stops and records every write the steps' own page tries (step, method, host and path; never sent), the review page lists them as `Step 7 sends POST portal.example.com/export.asp`, and each ticked one is signed on its step as `"allow"`: a run sends exactly that, only while its step runs, at most 3 times. Only POST, PUT, PATCH and DELETE are learned, at most 50 listed. Steps the test run stopped in at a form post that would load a new page come to approval partly replayed (any other stop fails the import, naming what was blocked); **RPA: 3 Approve steps** refuses those (approve them on the import form). A run that passed without a blocked request says a signed run stops at each one left unticked. The query string of an allowed request is not checked. A blocked request in a signed run says the line to add under **Other requests to allow**. After such a step, and after each step of the import's test run, the run waits for the requests the step started for at most 2 seconds, and never for an event stream or a request open longer than 2 seconds, so a page that polls does not slow each step down to its timeout.
- **RPA Site Login: Approvers May Allow Requests**: turned on, a request the approver allowed passes on the Site Login's sites without a line in **Forms It May Submit**. Off by default: credentials saved before this version keep the strict rule (the request must also be in Forms It May Submit) until the field is turned on. The setup command turns it on for the sample site's Site Login it makes.
- **TOTP Secret takes an `otpauth://totp/` link** (an authenticator's QR code or export) as well as the key; a link for codes other than SHA-1, 6 digits, 30 seconds is refused. A key with a character outside base32 or shorter than 16 characters stops a run whose steps make a code from it, before the browser opens, as a configuration error that does not quote it; a run that makes no code from it is not stopped. A code made from the key that the site refuses stops the run `auth_blocked` and opens the login breaker for that account, as a wrong password does (in 0.1.0 it failed later as a changed site, run after run); a corrected key gets one try. The many-accounts guide says how to give each account's key to the Site Login, so a code needs no Windows desktop.
- **New error code** `runner_unavailable`; `busy` also means a desktop runner busy with another run. A failure's guidance is on its error item too (`details.guidance`). `browser_unavailable` names `rpa status` on the Windows machine by `rpa.cmd`'s full path.

### Changed

- **The template `RPA: 1 Create tables` is gone.** Templates 2, 3 and 5 and the generated workflows make the Data Tables when they are missing.
- **RPA: 2 Data feed** ends a failed run at **Stop and Error**, so it shows as failed in n8n, after it writes the run's row to `playwright_runs` and sends an alert that says what to do and names a version still waiting for approval.
- **RPA: 3 Approve steps** asks for approval of desktop steps too, says `version N`, and lists the steps as sentences built from the steps; Sign Steps refuses when those sentences differ from the steps it signs.
- **An approval by email that Sign Steps refuses is not a rejection**: RPA: 3 Approve steps marks the row `failed` (0.1.0: `rejected`) and mails the approver why, and RPA: 2 Data feed does not repair that bot again while that row is newer than the version in use. It also mails the approver when it does not send steps for approval, and does not move the active row back to pending when the same steps are sent again.
- **A generated workflow's browser Run steps has AI Repair off**, also for UiPath projects (0.1.0 had it on); its note says how to turn self-repair on.
- **After `login_failed`**, a corrected username, password or TOTP Secret gets one try without a new **Login Breaker Reset Key**.
- **The Site Login's user name is masked only as a whole word in its own case** (in errors, logs and traces), in rows, `read` values and file names only when longer than 3 characters, and it no longer stops a screenshot or PDF of a page that shows it. In 0.1.0 it was masked like the password, in any case and inside other words: a user name such as `ops` cut rows apart (`Workshops`), and a page saying "Signed in as ops" could not be captured.
- **Max Seconds** may be up to 600 (was 300), and a browser step's `timeoutMs` up to 300000 (was 120000).
- **Messages**: a step list that does not parse reads `invalid steps: …` (was `invalid script: …`); a blocked request names its method, host and path and where to allow it; a site the browser cannot reach and a value a field refuses are said in plain words (the latter is `policy_violation`); `locked_out` says "this account"; guidance is shorter and fits its cause.
- **The RPA Browser credential is no longer marked required** on the node: desktop steps run without it. A browser operation without it fails with `This operation runs in a browser: attach an RPA Browser credential.`
- **The RPA Site Login's Forms It May Submit and Requests That Only Read take no expression**, as its sites and pages do.
- **The compose stack** runs n8n 2.45.3 (0.1.0: 2.41.0), builds the package in a `node:26-alpine` stage, runs Mailpit 1.32 with its mail in the `mailpit_data` volume, and sets `N8N_WEBHOOK_URL` (n8n 2.45 warns that `WEBHOOK_URL` is deprecated). Its project name (`COMPOSE_PROJECT_NAME`) and every published port (`RPA_N8N_PORT`, `RPA_SANDBOX_PORT`, `RPA_MAILPIT_PORT`, `RPA_BROWSER_PORT`) can be set in `.env`, n8n's form and approval-link address follows `RPA_N8N_PORT`, and the images it builds are named after the project, so a second copy runs beside the first. `RPA_N8N_PUBLIC_URL` and `RPA_N8N_BIND_ADDRESS` (unset by default) let another machine, such as the Windows machine's recorder, open n8n's forms; with a bind address, the setup command says that n8n no longer answers on `localhost`. It mounts the `exports` folder as n8n's `/home/node/.n8n-files`, where **Write File to Disk** may write.
- **The sample site** (repository only) can send its sign-in code by email: with **Sign-in MFA** at **Code by email** on its admin page, every account gets a code page whose **Send me the code** mails a code to the account's own address, through Mailpit in the compose stack (`PORTAL_SMTP`). A new sample, `docs/samples/sandbox-email-code.steps.json`, takes that code from template 6.
- The README and the guides are rewritten: who it is for, how to install each part, a quick start, and the ways in (a browser bot, a desktop bot, a bot you already have, a coding agent); the reference moved to `docs/reference/`.

### Fixed

- **A rejected password is `login_failed`** without a `detect` step: when the site sends the password page back, the step fails and the login breaker opens. In 0.1.0 the run passed the sign-in and failed later as drift, and AI Repair then tried to repair it.
- **Import Steps drops a recorded password from fields named in other languages** (Kennwort, contraseña, mot de passe, パスワード and more) and from a field named `pass`. Passenger, passport, compass and bypass fields are no longer taken for password fields.
- **A `paginate` whose body holds a `submit` or a `download`** takes no `{{var.name}}` in its own `when`, `expect` or `next`: they decide how often the write runs.
- **A UiPath browser bot that downloads a file** can be approved: the import form asks about the file it downloads. A generated workflow keeps **Allow Private Network** when the import had it on.
- **The approval emails say that the evidence and the change list are as reported by the run**; Sign Steps recomputes the safety flags from the steps.
- **Allow Unsigned Writes** and the README say what the switch hands over: unsigned steps may sign in, so whoever can set the steps drives the Site Login.

### Security

- **Sign Steps signs only where approval happens**: in the import form's executions at its production address and in **RPA: 3 Approve steps** called as a sub-workflow. In a test run (the editor, a form's test address, the MCP's `test_workflow`), a retry, an evaluation or a schedule it signs nothing and says so; **Check Only** still answers.
- **Sign Steps never signs in a workflow the n8n MCP can see** (**Available in MCP** on), whatever the mode. Templates 2, 3 and 5 come with Available in MCP off, and the setup command writes it on each form it makes or updates. These are tripwires, not walls: [Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#agents-and-the-n8n-mcp) says what they cover.
- **A mail for every signed version**: RPA: 3 Approve steps says it in the confirmation it sends its approver, and RPA: 5 Import a bot sends one from **Notify approvers** to the Approver Allowlist (that node comes turned off: pick an SMTP credential on it and turn it on).
- **Sign Steps refuses steps imported with another RPA Site Login than its own** (Import Steps names the Site Login on each browser item), and template 3's approval email says which Site Login it signs for.
- **In a workflow the MCP can run, Import Steps opens a private address only on a site the person named**: the Site Login's sites, or without one **Also Allow These Sites**, never on the start URL a request sends alone.
- **CDP: the engine asks for the browser's address itself**: it follows no redirect, sends the token only to the configured host and port, and connects over `wss://` when the Endpoint URL is `https://`, whatever host or scheme the answer names. In 0.1.0 Playwright's own discovery followed redirects and used the address the answer named.
- **The RPA Browser credential's Mode, Connection Line, Endpoint URL, Token, Certificate Fingerprint and Private Network Endpoint take no expression**, so item data cannot choose where the token goes.
- **Azure's host address 168.63.129.16 counts as a private address.**
- **Traces drop more**: every header or form field whose name holds token, api key, secret, session, csrf, auth or password, the bodies of every write (sent and received), values under JSON keys of those names, and the values of URL parameters such as `token`, `sid` and `;jsessionid=`, also escaped in a script. A try's trace drops the body of every file the browser downloaded.
- **The Windows installer sets the data folder's access rules through handles**, so a link planted in that folder is not followed.
- **Release checks**: the attestation commands in the docs name the signing workflow and the tag (`--signer-workflow`, `--source-ref`); npm gets the tarball of a build-only job, compared with the test job's, under a dist-tag for every publish; CI refuses a workflow action not pinned by a full commit SHA; the Windows build restores NuGet packages from lock files.
- **Template 3's approval emails show step and page text as text.** n8n's send-and-wait email turns `&lt;`, `&gt;`, `&amp;` and quotes back into characters, so a name, a step, a value, the evidence or the change list holding markup could show in 0.1.0's approval email as a link or an image. Template 3 now writes `<`, `>` and `&` in that text as `‹`, `›` and `＆`, and an address in step text is not a link. Sign Steps still checked what it signed. Import template 3 again after the upgrade.
- **RPA: 5 Import a bot** refuses an address that carries values (anything after `?`) before anything is read: n8n fills a form's fields from its address.
- A secret variable's value is masked in screenshots, and a screenshot or PDF of a page that shows one is refused.
- A sign-in judges a login form by its own action, and a refusal names the address to list under **Pages Where the Password May Be Typed**.
- With Basic Auth on the import form, the form's pages after the first are not behind the password: anyone who has a page's address can open and submit it.
- The RPA Secret Variables credential is not bound to the signed steps: share it only with people who may approve imports ([Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#secret-variables)).
- Desktop AI repair sends what the app's windows show to the chat model's provider: the UI Automation text and, unless **Show the Model Screenshots** is off, screenshots. Ordinary app data, such as grid values, is not masked. Text the runner cannot read (inside an image, or in a control drawn by hand) is not covered ([Desktop runs](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#desktop-runs)).

### Upgrading from 0.1.0

Nothing stored is renamed: the node type `playwright`, the four 0.1.0 credential types and their fields, the Data Tables
`playwright_steps` and `playwright_runs`, and the signatures of approved browser steps are read as before. In this order:

1. **Before you upgrade, answer every approval email that is still open**: approve or reject it in **RPA: 3 Approve
   steps**. The 0.1.0 compose stack's Mailpit keeps no mail, so the upgrade deletes open approval emails. An approval
   answered after the upgrade is still signed, but one whose email is gone can only expire (after `approvalTimeoutHours`
   in template 3's **Settings**, 72 by default), and until then the data feed reports a changed site instead of
   repairing it. From this version on, Mailpit keeps its mail in the `mailpit_data` volume.
2. **Upgrade the node and the browser together.** On the compose stack: keep `.env`, update the repository, and run
   `docker compose up --build -d`. This moves n8n to 2.45.3 (from 2.41.0), builds the browser of this version and moves
   Mailpit to 1.32. Your workflows, credentials, Data Tables and login breakers are kept. Sign in to n8n again
   afterwards. Elsewhere, use the image `rpa-browser:0.2.0`: the gate's TLS, token file and listen address need it.
3. **Your 0.1.0 workflows keep running.** Their RPA nodes stay at version 1 with their credentials, signed bots keep
   running on their schedule, and `playwright_runs` keeps its columns. A new RPA node is version 2. These changes
   refuse what 0.1.0 allowed; check each one that applies to you:
   - **RPA Site Login fields take no expression**: a Site Login whose **Forms It May Submit** or **Requests That Only
     Read** is set with an expression stops runs with a configuration error that names the field. Type the lists in.
   - **RPA Browser fields take no expression**: Mode, Connection Line, Endpoint URL, Token, Certificate Fingerprint
     and Private Network Endpoint set with an expression stop runs with a configuration error that names the field.
     Type each value in the credential.
   - **A CDP browser must answer on the host in Endpoint URL**: the engine follows no redirect and sends the token to
     no other host, so a CDP service whose address answer names another host, or redirects, now fails
     `browser_unavailable` and says which. Put the address it names (its `wss://` address) in **Endpoint URL**.
   - **A TOTP Secret is checked**: one with a character outside base32, or shorter than 16 characters, stops a run
     whose steps make a code from it, before the browser opens, as a configuration error. Put the authenticator's key
     (or its `otpauth://totp/` link) in the Site Login's **TOTP Secret**. A code made from it that the site refuses
     now opens the login breaker, as a wrong password does.
   - **Sign Steps signs only in the approval paths**: in the import form's executions at its production address and
     in **RPA: 3 Approve steps** called as a sub-workflow, and never in a workflow with **Available in MCP** on. A
     Sign Steps node that signed in a test run, on a schedule or in another workflow now answers with a configuration
     error and signs nothing. Approve on the import form or by email through template 3, and keep Available in MCP off
     on the workflows that sign.
   - **Private addresses in a workflow the MCP can run**: there (the agent entry's `try` and `approve`, and any
     workflow with Available in MCP on), Import Steps opens a private address only on a site the person named: the
     Site Login's sites, or without one **Also Allow These Sites**. A start URL on your own network that came only with
     the request is refused. Put the site on the Site Login, or in Also Allow These Sites on that node, and leave
     **Allow Private Network** on there.
4. **A login breaker that opened in 0.1.0** still stops every account of that Site Login after the upgrade, even with
   the credential corrected: 0.1.0 kept it under the Site Login alone. Its message says so (`before the upgrade`).
   Type a new value in **Options → Login Breaker Reset Key** on the node to let the next run log in.
5. **Bots made by 0.1.0's import have no sign-in check.** In 0.1.0 a wrong password failed later, as a changed site.
   Now it fails `login_failed` at the sign-in and opens the breaker.
6. **Import templates 2 and 3 again, together**, as new workflows. Template 3 has the security fix above and shows each step as
   a sentence. The 0.1.0 template 3 keeps working, so nothing reminds you. In the new template 3, pick what its
   **Set once** note names: the SMTP credential on its email nodes, and on its RPA nodes the same RPA Step Signing and
   RPA Site Login your data feed uses. Point **Approve steps** in your data feed at the new template 3, then unpublish
   the 0.1.0 templates 3 and 2. Import the two together: the new template 3 marks an approval it could not sign
   `failed`, and only the new template 2 reads that row. A 0.1.0 template 2 never sees it, and repairs (and pays for)
   the same steps again on every run.
   Template 1 is gone: the templates create the Data Tables themselves, and use your 0.1.0 tables as they are.
7. **Set up the import form with the setup command**, or import template 5 again. The command uses your project's
   **RPA Step Signing** credential whatever its name (0.1.0 had n8n name it `RPA Step Signing account`), so your
   bots still fit the form; it names the credential in its last lines. With several, it asks which one, or takes
   `--signing-key "<its name>"`. It reuses your **RPA Browser** the same way.
8. **The 0.1.0 form**: with 0.1.0's **RPA: 5 Import a bot** in your project, the command says that RPA 0.1.0 made
   it, lists what was changed in it by hand since, and asks `Update this form to this version? (y/N)`. `y` keeps
   its address, title, the credentials picked on its nodes, Allow Private Network and the workflow on Approve steps,
   and its new **Sign steps** signs with your key for the Site Login on **Import steps**. Its sign-in becomes n8n's
   sign-in; add `--form-login basic` to keep its Basic Auth login. Imports are then approved on the form; its sticky
   **Approval by email** says how to send them to template 3 instead. Without a terminal it asks nothing and changes
   nothing. An archived workflow is not counted.
9. **Queue mode**: on a version 2 node, turn on **Share Login Breaker Across Workers (RPA Redis)** before you can pick
   RPA Redis. Version 1 nodes keep their RPA Redis credential.
10. **Workflows the import form makes** write their run log to the `playwright_runs` table you have. A table made by
    0.1.0 has no `account` column, so that value is not logged there; when n8n does not report the table's columns,
    only the 0.1.0 columns are written, so the row is never refused
    ([Data Tables](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/templates.md#data-tables)).

## 0.1.0 (2026-10-28)

First public release: the node `n8n-nodes-rpa` 0.1.0 on npm (the same tarball is attached to the GitHub Release, with
a build attestation) and the image `ghcr.io/jb-n8n/rpa-browser:0.1.0` (Playwright 1.63.0).

### The node

- **Quick operations**: Screenshot, Get Page, Save as PDF, Extract Data (table or list), Fill and Submit Form, Download
  File. A URL and one or two fields; GET only, except the form's own submit.
- **Run Steps**: a JSON list of browser steps for sites behind a login, with a Site Login credential (username, password,
  TOTP) whose secrets reach the page only through a sign-in step and are masked everywhere. Optional AI Repair: when
  the steps stop matching the site, a chat model finds the data in the same browser, the engine compiles its actions
  into new steps and proves them in a fresh browser with no model and no writes. The repaired steps carry the proof
  run's trace for the reviewer.
- **Sign Steps**: signs approved steps with an HMAC key; Run Steps refuses unsigned or edited steps by default.
- **Import Steps**: turns a Chrome Recorder export, Playwright code or a UiPath project into steps for approval. Typed
  passwords are never imported, imports never write, and what passes a fresh-browser replay comes out on Repaired
  Steps for Sign Steps. A UiPath import also returns the rest of the bot as an n8n workflow file, in which each browser
  sequence has AI Repair on and sends its repairs to approval.
  - An imported sign-in keeps a "Stay signed in?" answer (No, Yes or "Don't show this again") in the login block, and a
    code typed from a UiPath TOTP activity becomes the sign-in's code (the Site Login's authenticator types a fresh one).
  - With an Expected File, a dialog's confirming click (Continue, OK, Save) that ends the recording after the export
    click, with no address change or URL check between them, becomes the download.
- **Two-page sign-ins**: `signIn.next` for identity-first sign-ins (email, Next, password, as Microsoft Entra and Okta
  do); the agent and the importers build it. A rejected username is `login_failed` when the site sends the username
  page back; an inline error on the same page times out as drift, and AI repair is not attempted once the username was
  typed.
- **Self-healing downloads**: download steps can declare file checks (name, type, columns, rows), enforced on every run;
  AI repair of steps that download one checked file; **Expected File** for a first run; the file's facts as evidence in
  the review and checked by Sign Steps.
  - File checks find the header in the first 10 non-empty rows, and the CSV delimiter is the one with consistent
    per-line counts (semicolon files with decimal commas work).
  - A repair keeps the click of a failed download trigger that opened a dialog (for example an Export → format popup),
    shown in the change list as "Open <trigger>". When the agent itself tries a download on such a control and the
    click opens a dialog without a file, the click is kept as a successful click before the agent's dialog steps.
  - Downloads refuse a Chrome DevTools Protocol (CDP) browser connection up front with a configuration error: CDP
    cannot read downloaded files.
- **Requests That Only Read** on the Site Login: POSTs that only read (for example an OData `$batch` or a report
  screen's postback) pass in every run, are never counted as writes, and are listed in the review evidence.
- **Repairs**: typed filter values that equal one run variable compile to `{{var.*}}`, and the agent's prompt carries the
  run's variable names and masked values. Repairs no longer propose `#id` fallbacks on generated ids (SAP, UI5, React,
  Ember, hex salts) or `href` fallbacks carrying a session segment. A repair fills each field once. The agent sees what
  a field already holds, but never a value on a login page or in a credential-class field. Proofs open the work's entry
  page with the reused session, so sites that keep window state on the server (such as SAP GUI for HTML) prove.
- **Approval**: the approval text renders every value on one line and quotes values that could fake a clause. A pending
  Repaired steps item with an unsafe value, or a download step with no checks (shown as `checks: no checks`), is refused at Sign
  Steps once and must be produced again. When "RPA: 3 Approve steps" activates a version, older `active` rows of the
  same name become `superseded`.
- **Queue mode**: with several n8n workers, an **RPA Redis** credential on Run Steps shares the login breaker and the
  run lock between them; a lock left by a worker that died frees itself. In queue mode, Run Steps with a Site Login
  and no Redis credential is a configuration error.
- **Browser service**: runs wait up to 60 s for a free browser session, then fail `browser_unavailable` with "no free
  browser session"; the credential test passes when every session is busy. With Slow Motion on, a live view shows the
  running step in Browser Server mode too.
- **Step schema**: a JSON Schema of the step document (`dist/schema/steps.schema.json`) for editor autocomplete.
- **Templates**: Hello world, "RPA: 0 Connection check" (proves the browser reaches your site), the self-healing data
  feed (create tables, the feed, approve repaired steps) and "RPA: 5 Import a bot" (a form in front of Import Steps,
  with approval through "RPA: 3 Approve steps").
- **Safety**: a per-run site allowlist, checked on every redirect hop before the browser sends it, private networks
  blocked by default, writes only where steps declare them, a login breaker and a run lock per Site Login, scrubbed
  browser traces.
- **Browser connections**: a browser server over the Playwright protocol (such as Browserless or the `rpa-browser`
  image), Chrome DevTools Protocol, or a local browser for development. Slow Motion for live views and debugging.

### The browser service

- **The `rpa-browser` image**: Playwright's run-server behind a token gate, with a supervisor under tini. A session
  limit per replica (`503` busy), `/healthz`, Prometheus metrics on port 9464, drain on stop, and optional ECS task
  protection and CloudWatch EMF metrics. Published to GHCR for linux/amd64 and linux/arm64 with a build attestation.
- **Helm chart** `deploy/helm/rpa-browser` (KEDA, CPU or fixed scaling; NetworkPolicy; optional Cilium FQDN policy) and
  **Terraform modules** `k8s-browser` and `aws-ecs-browser`, with eks-attach, ecs-attach and EKS-managed
  (`terraform-aws-n8n`) examples. The token never enters Terraform state.
- `deploy/scripts/configure-n8n.mjs` creates the RPA Browser credential and imports the templates through n8n's public
  API; runbooks for Kubernetes and Amazon ECS in `docs/deploy/`.

### Sandbox (repository only, not in the package)

- The sandbox site gained an SAP look-alike (a classic web GUI and a Fiori list report), a realistic mode with an SAP
  logon, SAP GUI for HTML and an OpenUI5 Fiori app, single sign-on with MFA in front of it (`SANDBOX_SAP_LOGIN=sso`),
  and an identity-first mode (`SANDBOX_SAP_LOGIN=sso2`, with an optional "Stay signed in?" page, `IDP_KMSI`), with an
  onboarding runbook in `docs/onboarding/`.
