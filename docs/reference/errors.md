# Errors reference

A failed run is an n8n error whose message starts with a code: `<code>: <message>`. A message from a step starts with
the step's intent, for example `Take a screenshot: No element found ...`. A failed desktop step starts with its number
and intent instead, for example `Step 3 (Click Save): no element matched ...`. The error's description in n8n says what to
do. No message holds a URL query string, a token or a user name.

**On the error output.** With **Settings → On Error → Continue (using error output)**, a failure goes to the node's
error output as an item (n8n sends an item to the error output only when it has no other). n8n passes the node's input
item through, so that item has every field of the input item, such as each account's `username` and `password` from
an accounts list, and these three fields added:

- `error`: `"<code>: <message>"`
- `message`: the message without the code
- `details`: everything else: `code`, `message`, `name`, `version`, `lane`, `hash`, `stepIntent`, `durationMs`,
  `llmTokens` (chat model tokens the run used), `llmCalls` (chat model calls it made), `submitted` (`true` once a
  submit was sent), `nothingWritten` (Run Steps: `true` only when the node knows nothing was written, a refusal before
  the run or a run that failed before any write left; absent when it does not know, as after a run that may have
  written), `log` (the steps that finished), `traceRef` (the binary field that holds the scrubbed trace), `traceNote` (why there
  is no trace: one larger than 32 MiB is not kept) and
  `guidance`: what to do, the error's description in n8n without its leading code, which n8n does not show for an item
  on the error output. It is empty when the message itself says what to do (a secret not allowed where it would be
  typed, an app the runner may not start). When they apply, `passwordChanged`, `repairOff`, `cause` (on a `busy` run
  refused for lack of capacity, with `nothingWritten: true`: `no_free_session` when no browser session was free within
  **Wait for a Free Browser Session**, `no_free_machine` when RPA Control had no free machine within **Wait for a Free
  Machine**, beside its `controlError`), and `policyHash` (with a
  valid [instance policy](instance-policy.md)) are there too. With an RPA Site Login, Run Steps adds `account`: the
  user name of that Site Login, also when the run stopped before it signed in, never the password or a code

Read them as `{{ $json.details.code }}` and `{{ $json.details.guidance }}`. Because the input item's values are there
too, send on only the fields you need, never the whole item: it may carry a password. The workflow the import form hands over
shows the code, the message and the guidance in its **Stop and Error** message (with many accounts, of the first
failure, then how many more failed and their codes; the run log names each account) and writes them to its run log row. On a run log table made by
an earlier version whose columns n8n does not report, it writes only the first version's columns.
The error output is output 1 on every operation, and output 2 on Run Steps with AI Repair on and on Import Steps.

### Failure evidence of a desktop run

When a desktop step fails, the failed item shows what the app looked like at that moment, for the person who fixes
the bot. The node asks the runner for it right after the failing step, before AI repair changes anything:

- binary `screenshot` (`<name>-failure.png`): a picture of the app's own windows, with secrets and typed values
  covered by black boxes. It is the same masked picture AI repair uses, and it is at most 1,280 pixels on its longer
  side. Each number drawn on it is the number of a control in the list below (12 is `[e12]`).
- binary `controls` (`<name>-controls.txt`): the window's controls as text, as AI repair reads them: at most 400
  controls and 12,000 characters, cut with a line that says so. Values typed in this run show as `[secret]`, and a
  password field as `value=(hidden)`.
- `details.evidence`: `picture` (both), or `text` (the control list only; `details.noPicture` says why, for example
  that the runner could not cover every value it must, that less than 15 s of **Max Seconds** was left, or that the
  steps are not signed and use RPA Secret Variables, whose values never go to the runner). A picture larger than 4 MB
  is left out, never cut.

The evidence is there only when n8n keeps the failed item, that is with **Settings → On Error** set to **Continue
(using error output)** or **Continue**. When the node stops the workflow instead, n8n keeps no item of it, as for the
failure picture of browser steps: then nothing is taken, `evidence` is `not_kept` in the error's context, and the
**RPA: Operations** mail says so. The first 10 failed items of one node run carry evidence; later ones say `limit`.
There is none for a run that failed before its first step (no machine, the app did not start), lost its runner, was
cancelled or ran out of time, and none when AI repair fixed the steps. The instance policy can turn it off
(`desktop.evidence`). What the picture and the list do not hide, and who can read them:
[Security: Desktop runs](security.md#desktop-runs).

A configuration error (a missing credential, a bad option, a setting that must be typed given as an expression) is
not a run failure. On the error output it has `details` `{ configError: true, code: null, ..., guidance }`, the
guidance reading `Check the node parameters and the RPA credentials.` An optional group's variable that is neither
true nor false is a configuration error too, with its own guidance: set it in **Run Steps → Options → Variables**
([Optional groups](steps.md#optional-groups)). A Sign Steps refusal reads
`Sign Steps refused: <reasons>`.

The [instance policy](instance-policy.md) adds two: a refusal by the policy is a configuration error whose message starts
with `instance policy:`, and a policy file that is set but not valid stops every RPA operation before its first item
with `policy_invalid: <what is wrong>` (`details.code` `policy_invalid` on its error items). See
[When the policy is not valid](instance-policy.md#when-the-policy-is-not-valid). An RPA Site Login or RPA Secret
Variables credential with **Require Instance Policy** on, on an n8n process without a policy, is a configuration error
of the item whose message starts with `policy_invalid:` and whose `details.code` is `policy_invalid`
([Secrets that require a policy](instance-policy.md#secrets-that-require-a-policy)).

## Codes

The same codes ship in the package as `dist/error-catalogue.json`, each with the node's own guidance as its fix (the
text of `details.guidance`, in other words than this table) and who acts on it (`agent`, the coding agent that builds
the bot, or `person`). `npx n8n-nodes-rpa explain` reads a failed execution and answers
with them; Import Steps' error item has `details.guidance` and `details.decidedBy`.

| Code | Meaning | What to do |
|---|---|---|
| `login_failed` | The site rejected the username or password. No further login is tried with them (the login breaker opens). | Correct the username or password in the RPA Site Login or, when its Username and Password are expressions, in the data they read: the next run tries once. If they were right, type a new value (any text, such as today's date) in **Options → Login Breaker Reset Key**. |
| `account_locked` | The site says the account is locked. | Unlock it with the site owner, then change **Options → Login Breaker Reset Key**. |
| `auth_blocked` | The site asked for a second factor this run could not answer. The message says which: no TOTP Secret; the site refused the code made from the TOTP Secret (a wrong key, or the n8n host's clock off: the login breaker opens for that account as for a wrong password, and a corrected TOTP Secret gets one try); the One-Time Code Workflow gave no code (for example because it is not published, or timed out); several code mails fitted the sign-in (the one-time sign-in code workflow took none); or the site refused the workflow's code twice, or the workflow gave the refused code back; or, after the password, the site moved to another of its sign-in pages and asked there for another kind of code or second factor than the sign-in step types (`the sign-in did not finish: …`, naming the page, the code field the step waited for and what the Site Login has). After a refused code the login breaker opens for that account, as for `login_failed`; when no code was typed it does not. | Add the TOTP Secret to the Site Login, or fix and publish the One-Time Code Workflow. For a code by email, check `sender`, `subjectHas`, `mailFor` and `codePattern` in the one-time sign-in code workflow's Settings, and let logins that share a mailbox sign in one after another. After a refused code, type a new **Options → Login Breaker Reset Key** once the workflow is fixed. When the site asks for another kind of code, change the sign-in step for what it asks now ([Sign-in](steps.md#sign-in)). A push message or a hardware key needs a person to sign in. |
| `site_down` | The site did not answer, returned a server error, or the first page did not load in time. | Try again later. |
| `browser_unavailable` | The browser could not be reached, refused the token or the certificate. | Check the RPA Browser credential ([Where the browser runs](../install/README.md#where-the-browser-runs)). On a Windows machine, run `rpa.cmd status` there ([the rpa command](../install/windows.md#5-the-rpa-command)). |
| `drift_detected` | A step did not find what it expected: no element, more than one, or one that could not take the action. For a browser control that is not there, the message also says what the page shows instead. | Correct the step, or record it again and approve the new version. Browser and desktop steps can repair themselves with AI Repair. |
| `not_found` | The page or the data was not found. | For a page (HTTP 404 or 410), open its address in a browser, then correct the URL or the steps' start site. For data (the Goal of AI Repair, or the value a desktop step looks for in a row), check on the site that it exists, then correct the Goal or the value. The error item's `details.log` shows the steps that ran. |
| `incomplete` | Not every row the page states was read, a capture failed, a limit was hit, the run timed out, or it was cancelled. | For a limit (**Options → Max Seconds**, a paginate step's max pages, a download's size), raise it if the larger result is expected. For fewer rows than the page states, or none, open the page and check that the rows are there, then check **Options → Stated Total Pattern**, **ID Pattern** and **Text That Means No Results**. Files downloaded before the stop are on the error item; its `details.log` shows how far the run got. When self-repair stopped, see [A repair that stops](#a-repair-that-stops). |
| `script_untrusted` | Nothing ran: the steps are not signed, or the signature does not fit (another signing key, Site Login, n8n instance, name, version or start site), or the approval expired or its version was revoked, or their row was changed after they were approved. The message names the reason ([Messages](#messages)). | Approve the steps again after reading every step on the form. If nobody changed the setup, check who edited the `playwright_steps` table. See [Security](security.md#if-the-signing-key-is-lost-or-changed) for a changed key. |
| `policy_violation` | The run tried something its rules do not allow, and stopped. The message says what: a site that is not allowed, a write, a password field, an app the runner's policy does not allow, or a desktop write that was not marked. | If it was meant, change the rule that refused it where it is kept: in the RPA Site Login, the RPA Secret Variables credential, the node's Options, or the desktop runner's policy. For a desktop step that saves or sends, the rule is its mark as a write, set when its steps are approved. |
| `locked_out` | No login was tried, because an earlier one with this Site Login failed (a rejected login, or a one-time code the site refused), or a run changed its password earlier in this execution. | Correct the login (username, password or TOTP Secret) in the RPA Site Login or in the data its expressions read, or change the reset key (as for `login_failed`). After a password change, store the new password where the Site Login reads it. |
| `busy` | Another run with this Site Login or this desktop runner is going on, or through RPA Control no machine was free within the wait ([Through RPA Control](#through-rpa-control)), or no session of the browser service was free for the whole **Wait for a Free Browser Session**, every session in use or the service shutting down (the message ends in `(no_free_session)`, and `details.cause` is `no_free_session`). This run was skipped, and nothing was written. | Nothing, or run less often. For a work queue item, defer it, as the `queue-work-items` and `queue-work-items-browser` patterns do, so it keeps its attempt ([A run refused for lack of capacity](../guides/long-work.md#a-run-refused-for-lack-of-capacity)). When the browser service stays full, raise **Options → Wait for a Free Browser Session** (at most 600 seconds), add browser capacity (more replicas or more sessions per replica), or start fewer runs at once. |
| `password_change_failed` | A sign-in set a new password and the site did not confirm it. The login breaker stays closed. | Keep the pending password, and check the site's password rules ([Sign-in](steps.md#sign-in)). |
| `runner_unavailable` | n8n could not use the desktop runner: not reachable, token or certificate refused, Windows session locked, or the app not installed where the policy says. Through RPA Control also a revoked machine, an RPA Control that cannot be reached, or a run whose outcome is unknown ([Through RPA Control](#through-rpa-control)). | Check the RPA Desktop Runner credential, then run `rpa.cmd status` on the Windows machine ([the rpa command](../install/windows.md#5-the-rpa-command), [Windows guide](../install/windows.md#11-when-something-fails)). |
| `not_started` | One Session for All Items stopped before this item, so none of its steps ran (`submitted` is always false): an earlier item failed, the connection to the machine ended, the time left of the run would not fit another item, or the execution was cancelled. The message says which. | Deal with the item that stopped the session, then run these items again in another execution, or put the work in queue items ([One Session for All Items](../guides/desktop-bot.md#one-session-for-all-items)). |

**The login breaker.** With a Site Login, one failed login stops every further login with it and the same username, so
a wrong password does not lock the account. Other accounts of the same Site Login keep running. A changed username, password or TOTP Secret gets one try. In other cases, change **Options →
Login Breaker Reset Key**. A breaker that opened in version 0.1.0 needs a new reset key in every case. In
queue mode with an RPA Redis credential the breaker is kept in Redis ([n8n operator reference](operator.md#login-breaker-and-run-lock)).

## Messages

The messages you meet most, word for word:

| Situation | Message |
|---|---|
| No server reachable | `browser_unavailable`: `Could not connect to the browser server at ws://browser:3000/. Is it running? With the compose stack: docker compose up -d browser; on a Windows machine, run & "C:\Program Files\RPA Runner\rpa.cmd" status there in an administrator PowerShell (README: Where the browser runs).` |
| Wrong token | `browser_unavailable`: `The browser server at ws://browser:3000/ refused the token. Check the Token in the RPA Browser credential.` |
| Version mismatch | `browser_unavailable`: `The browser server is version X but this node needs Y. Use image mcr.microsoft.com/playwright:vY.` |
| The browser service requires an instance policy, and this n8n has none | `browser_unavailable`: `The browser service at ws://browser:3000/ accepts only an n8n that runs under an instance policy (BROWSER_GATE_REQUIRE_POLICY), and this n8n process has none. Set RPA_POLICY_FILE on every n8n process that runs workflows (docs/reference/instance-policy.md).` |
| No browser session free for the whole wait (every session in use, or the service shutting down) | `busy`: `No browser session of the browser service at ws://browser:3000/ was free within the wait of 300 s (no_free_session).` Nothing ran. The run waited **Options → Wait for a Free Browser Session** (300 seconds unless set), and its **Max Seconds** would have started only once it had a session. `details.cause` is `no_free_session` and `details.nothingWritten` is `true`, as a desktop run with no free machine has `details.cause` `no_free_machine`. A browser service that is gone refuses the connection and fails at once `browser_unavailable`. |
| Local Chromium missing | `browser_unavailable`: `Chromium not found. Run: npx playwright install chromium` |
| Certificate not trusted (Browser Server mode, no fingerprint) | `browser_unavailable`: `n8n does not trust the browser server's certificate. If the server uses a certificate of its own, put its SHA-256 fingerprint in Certificate Fingerprint (SHA-256) on the RPA Browser credential.` When the certificate is that of the configured address itself, no request and no token was sent. Read the fingerprint from the certificate file on the server (`openssl x509 -in <certificate file> -noout -fingerprint -sha256`). |
| Certificate not trusted (CDP mode) | `browser_unavailable`: `n8n does not trust the browser server's certificate. Use a certificate that n8n's Node.js process trusts, for example one from an authority listed in NODE_EXTRA_CA_CERTS.` When the certificate is that of the configured address itself, no request and no token was sent. |
| CDP discovery names another host | `browser_unavailable`: `The Chrome DevTools Protocol endpoint at https://cdp.example.com/ gave a browser address on another host (browser-17.vendor.example). The token is sent only to the host in Endpoint URL: if that other host is meant, put its wss:// address in Endpoint URL.` Nothing was sent to the other host. |
| CDP discovery redirects | `browser_unavailable`: `The Chrome DevTools Protocol endpoint at https://cdp.example.com/ answered with a redirect, which is not followed: the token is sent only to the address in Endpoint URL. Put the address it redirects to in Endpoint URL.` |
| Certificate does not match the fingerprint | `browser_unavailable`: `The browser server's certificate does not match the Certificate Fingerprint in the RPA Browser credential.` No request and no token was sent. Check on the server whether its certificate was replaced. If not, something else answers at that address. |
| Malformed fingerprint | `browser_unavailable`: `The certificate fingerprint must be 64 hexadecimal characters (SHA-256), with or without colons.` |
| Fingerprint with a `ws://` address | `browser_unavailable`: `A certificate fingerprint needs a wss:// Endpoint URL in Browser Server mode.` |
| Not http(s) | `policy_violation`: `URL must start with http:// or https:// (got "file:").` |
| Private address | `policy_violation`: `Blocked: intranet.example resolves to a private network address. Turn on Options → Allow Private Network if this site is on your own network.` |
| Private address in a try or an agent's import, on a site nobody named | `policy_violation`: `Blocked: sandbox:8080 resolves to a private network address, and this run opens one only on a site named on the node: add sandbox:8080 to Options → Also Allow These Sites.` Allow Private Network is on, but a try (Import Steps with **Try Only**, the agent entry's `try`), and an import in a workflow with **Available in MCP** on (the agent entry's `approve`), open a private address only on the Site Login's sites or on **Also Allow These Sites**, never on a start site that came only from the agent's request or the step document. |
| Site that is not allowed | `policy_violation`: `Blocked: the page tried to open cdn.other.com, which is not allowed. This run only visits example.com. Add it under Options → Also Allow These Sites if this is expected.` |
| A step that opens a site that is not allowed | `policy_violation`: `step "Open the archive" opens archive.example.org, which is not allowed. This run only visits example.com. Add it under Options → Also Allow These Sites (with a Site Login: its Sites the Browser May Open) if this is expected.` Nothing ran. |
| A form that posts to another site (Fill and Submit) | `policy_violation`: `Submit the form: the form posts to forms.other.com, which is not allowed. This run only submits to example.com. Add it under Options → Also Allow These Sites if the form is meant to post there.` Nothing was posted. |
| A step document that does not parse | `policy_violation`: `invalid steps: steps[0] has unknown key "colour"`. Nothing ran. Correct the document ([Steps](steps.md) lists every step and key), or import the bot again on the import form. |
| A secret on a host not listed | `policy_violation`: `<step>: A value from the RPA Secret Variables credential may not be typed on erp.example.com: the credential's May Be Typed Into does not list it. List it there only if the value is meant for it.` No guidance follows it. |
| A desktop app not listed for the secrets | `policy_violation`: `The RPA Secret Variables credential's May Be Typed Into does not list ErpDemo.exe, so this run may not start it. Add ErpDemo.exe there, or remove the credential from this node.` No guidance follows it. |
| A blocked POST | `policy_violation`: `<step>: a blocked request was attempted during the run: POST <host/path>. If it only reads data, list it in the RPA Site Login under Requests That Only Read ...` |
| Site not found | `site_down`: `The site sandbox:8080 could not be found: no site answers to that name. Check the address, and that the site is up. (browser: page.goto: net::ERR_NAME_NOT_RESOLVED at http://sandbox:8080/acme/login)`. A refused connection, a time-out and a certificate the browser does not accept are worded the same way, the browser's own text in brackets. The guidance says to check the address and that the site is up. |
| A value the field does not take | `policy_violation`: `Step 2 (Type into From): the field "From" did not take the value "first of September": it does not fit that field, for example text in a date field (browser: locator.fill: Error: Malformed value)`. The page did not change, so it is not `drift_detected`; the guidance says to correct that value and approve the new version. |
| Locator not found | `drift_detected`: `No element found for Visible Text "Sign In" on https://example.com/account after 30 s. Check the spelling or try Find by: Role and Name.` After its first sentence, a browser run says what the page shows instead: `The page shows these links and buttons: "Sign in", "Help".` See [A control that is not there](#a-control-that-is-not-there). |
| Locator not found, signed steps | `drift_detected`: the same first two sentences, then `The page no longer has that control. To go on, change the bot on the import form, or let self-repair fix it if it is set up (AI Repair on the RPA node).` A signed step cannot be edited on the node, so the message does not suggest another Find by. |
| Not unique | `drift_detected`: `Visible Text "Submit" matches 3 elements. Use a more specific locator; it must match exactly one.` |
| Not signed | `script_untrusted`: `The steps are not signed, or the signature is not valid, and Require Signed Steps is on. To sign a bot again, for example after the signing key changed, open the import form, leave Bot file empty and type the bot's name. Its steps may also have been changed in the Data Table after they were approved: read every step on the form before you approve. Steps used without the form: sign them with Sign Steps first.` On **RPA: Import and approve a bot**, the bot's name opens a page with the steps that run now: choose **Sign the approved steps again, unchanged** to sign them again. |
| A key-pair approval that is not accepted | `script_untrusted`: `The approval of these steps is not accepted (<reason>): <why>.` The reason in brackets is one of: `key_untrusted` (the key that approved them is not in `signing.trustedKeys` of the [instance policy](instance-policy.md)), `bind_mismatch` (approved for another RPA Site Login or another n8n instance), `statement_expired` (approve the steps again), `statement_not_yet_valid` (dated more than 5 minutes after this n8n host's clock: check the clocks), `steps_mismatch` (the steps, their name, version or start changed after they were approved), `signature_invalid` (no public key of the RPA Step Verification credential verifies it), `envelope_malformed` or `statement_invalid` (the signature was changed or is not one this version reads), `too_many_keys` and `invalid_argument` (the keys given to the check cannot be used). Nothing ran. |
| No approved version of the bot (Run Steps, **Steps From** **An Approved Bot**) | `No version of the bot "orders" is approved yet: approve one with the import form, or check Bot Name.` (a configuration error). Only with AI Repair off: with it on, the run is a first run, as with empty Steps. |
| The Approved Steps Workflow cannot be run (Run Steps, **An Approved Bot**) | `The Approved Steps Workflow could not be run: <why>.` (a configuration error, nothing ran). The reason is one of `it is not published: open it and click Publish`, `its setting This workflow can be called by does not let this workflow call it: add this workflow's ID to its list`, `it was not found: pick it again`, `it did not answer within 60 seconds` or `it stopped with an error: open its executions to see why`. The other workflow's own error text is not repeated. |
| The Approved Steps Workflow's answer does not fit (Run Steps, **An Approved Bot**) | `The Approved Steps Workflow did not answer with an approved version of this bot: <what>. Check that Approved Steps Workflow is RPA: Approved steps.` (a configuration error, nothing ran). What is wrong is one of `it returned 2 items, and returns one at most`, `its answer is for another bot`, `its answer has no name field of text` (also `steps`, `signature` or `approvedBy`), `its answer has no version field of a whole number` or `its steps field is not a step document with steps`. Nothing of the answer's content is repeated. A row whose steps, name or version were changed after approval passes this and fails `script_untrusted`, as mapped steps do. |
| Bot Name or Approved Steps Workflow empty (Run Steps, **An Approved Bot**) | `Bot Name is empty: type the name the bot was approved under.` or `Approved Steps Workflow is empty: pick the workflow RPA: Approved steps.` (a configuration error). An expression in either, or in **Steps From**, is refused as for every typed setting. |
| A revoked version | `script_untrusted`: `Version 3 of "orders" is revoked (version_revoked): the RPA Step Verification credential's Revoked Versions lets only version 4 and later run.` |
| A key-pair approval without the verify credential | `script_untrusted`: `The steps carry a key-pair approval (pw-steps/3), and no RPA Step Verification credential is attached: attach the one that holds the public key of the RPA Step Signing credential that approved them.` RPA Step Signing is never used to check one. |
| An approval not signed with a key pair | `script_untrusted`: `The approval of these steps is not accepted (not_key_pair): it is not signed with a key pair. Approve the bot again: open the import form, leave Bot file empty and type the bot's name, or sign its steps with Sign Steps.` The signature does not start with `pw3.`. Nothing ran, and no setting, date or key makes it run. Sign Steps' **Re-Sign an Approval** refuses such a row with the same message. |
| RPA Step Signing holds a shared key | `The RPA Step Signing credential holds a shared signing key (HMAC, from release 0.2), which no longer signs approvals. Make a key pair with the setup command (npx n8n-nodes-rpa setup --replace-signing-key) and use that credential.` (a configuration error, nothing was signed). The key it holds is not read. |
| A download of a type the step does not accept | `incomplete`: `Step 4 (Download the invoice): download type image/jpeg is not allowed`. If that file is expected, add its type under **Allowed File Types** (Download File), or to the download step's mime list in a step document. |
| Count mismatch | `incomplete`: `Expected 120 rows (the page says "120 results") but found 117. Nothing was marked successful.` |
| A repair that went in circles | `incomplete`: `the repair went in circles: it did the same action on the same page 4 times without finding anything new. It used 16 chat model calls and 66,827 tokens.` See [A repair that stops](#a-repair-that-stops). |
| A repair that used its limit | `incomplete`: `the agent ran out of budget: the token budget of 200000 ran out. It used 37 chat model calls and 200,492 tokens. The next runs do not try AI Repair again for these steps until the Goal, the steps or AI Repair Reset Key change.` |
| A repair that already failed | `drift_detected`: the step's own failure, then `(a repair already failed for steps version 3, so AI Repair did not run: change the Goal, approve a new version of the steps, or change AI Repair Reset Key in Options, to let it try again)`. No chat model call. See [A failed repair does not try again](#a-failed-repair-does-not-try-again). |
| Breaker open | `locked_out`: `A previous login of this account on example.com failed (the site refused its username, password or code from its TOTP Secret, or locked it), so no login was tried.` The breaker is kept per account: the item's `account` (and the run log's) says which one. |
| Breaker open after a refused code | `locked_out`: `A previous login of this account on example.com failed on a one-time code the site refused, so no login was tried.` Check the One-Time Code Workflow, then type a new **Login Breaker Reset Key**: correcting the login does not clear it. |
| Runner's address gets no answer | `runner_unavailable`: `Could not connect to the desktop runner at wss://...:8765/rpa/v1 (no answer within 10 s). Check, in this order: 1. The address in the Connection Line is one n8n can reach. ...` Nothing answered the connection itself within 10 seconds. When the line's address is a private one (10.x, 172.16.x to 172.31.x, 192.168.x, fc00::/7, fe80::/10), the message says so and gives the whole command that prints the line again with the right address: `& "C:\Program Files\RPA Runner\rpa.cmd" connection -ShowTokens -Address`, followed by the name or address n8n can reach, in an administrator PowerShell. |
| Runner not reachable | `runner_unavailable`: `Could not connect to the desktop runner at wss://...:8765/rpa/v1 (...). Is it running, and is the port open?` The connection was refused, or it was made and the runner did not answer within 60 seconds. In the mode where nobody is signed in, the sign-in takes part of that time. |
| Runner's desktop locked | `runner_unavailable`: `the desktop runner's Windows session is locked: unlock it or sign the runner user in again` |
| Windows package too old | `runner_unavailable`: `the desktop runner on that machine reports version 0.2.9; this node needs the Windows package 0.3.0 or later: upgrade the Windows package on that machine to this node's version` ([Compatibility](compatibility.md#the-windows-package)) |
| Runner protocol differs | `runner_unavailable`: `the desktop runner speaks protocol 2, newer than this node's 1: upgrade the RPA node (n8n-nodes-rpa) in n8n to the version of the Windows package on that machine`. An older protocol: `…; this node needs 1: upgrade the Windows package on that machine to this node's version` |
| Runner token wrong | `The desktop runner at ... refused the token. Check the Token in the RPA Desktop Runner credential.` |
| Runner certificate changed | `The desktop runner at ... presented a certificate with fingerprint ..., which is not the fingerprint in the RPA Desktop Runner credential. Nothing was sent.` |
| A protected button or key without its write mark | `policy_violation`: `Step 9 (Click Post): the target is a declared write control and needs write: true`, or `the key Enter could reach a declared write control of this run and needs write: true …`. The runner's policy protects that button (for example after **Allow this app…** in the recorder) and the step was not ticked as one that saves or sends when the bot was approved. The guidance says to sign the bot again on the import form and tick that step under "Which of these steps save, send or submit?", or to change the step. |
| An empty run variable in a choose step | `Step 6 (Choose {{var.company_code}} in Company code): the run variable "company_code" is empty, so there is no item to choose: give it a value in Options → Variables of the RPA node`. Said before the step waits for the list. |
| App not allowed | `policy_violation`: `the desktop runner is not allowed to start ErpDemo.exe. On the Windows machine, allow it: in the RPA Recorder choose "Allow this app…" after saving a recording of it, or as an administrator run: ...` No guidance follows it. |
| App not installed | `runner_unavailable`: `the desktop runner could not start ErpDemo.exe: it is not installed at the path the runner's policy names (allowedApps[].path). ...` |
| Runner busy | `busy`: `the desktop runner is busy with another run` |
| Missing variable | `missing input "<name>"`, followed by `(a secret goes in an RPA Secret Variables credential, any other value in Options → Variables)` |
| Desktop repair gave up | `drift_detected`: the step's own failure, then `AI repair did not fix it: the repair gave up: <the model's reason>. It used 1 chat model call and … tokens.` and the not-again sentence. Also when a fix would change a declared write step or move a step that types a secret variable: update that step by hand. |
| Desktop repair not tried | `drift_detected`: the step's own failure, then the reason in brackets: `(AI repair of desktop steps needs signed steps)`, `(AI repair is not available once a write step ran in this run)`, `(AI repair not attempted: the control was found but did not respond)` or `(AI repair not attempted: the file's checks failed)`. No chat model call. |
| Desktop repair not proven | `drift_detected`: `repaired steps withheld: the proof in a fresh session did not pass. Reason: …` and what it used. Nothing goes to approval. |
| Deliver Unconfirmed Rows on desktop steps | `Deliver Unconfirmed Rows applies to browser steps only: turn it off for desktop steps.` (a configuration error). Only on a node that offers the option: when Runs On is **A Windows desktop app**, it is not offered. |

Windows-side failures (the supervisor, the installer, the policy tool) are in the
[Windows guide](../install/windows.md#11-when-something-fails).

## Through RPA Control

A run through RPA Control ([install](../install/rpa-control.md)) fails with the codes above. RPA Control's own code is
in the message, in brackets. A failed run's `details` also has it as `controlError`, the machine and the connection
as `machine` and `channel` once RPA Control made a machine ready, and `outcomeUnknown: true` when the steps may have
run. A refusal before a machine was ready ran nothing. A configuration error is one the node's or the credential's
settings cause, as above.

| The message has | Code | What it means | What to do |
|---|---|---|---|
| `(no_free_machine)` | `busy` | No machine the run may use was free within **Wait for a Free Machine**. Nothing ran. | Run it later: the `queue-work-items` pattern defers a work queue item for one to two minutes, with its attempt, and sends it to review after 30 deferrals. If it keeps happening, give a longer wait (at most 3,600 seconds) or more machines in the pool; `control machines` shows whether they are online. |
| `(runner_busy)` | `busy` | The machine RPA Control gave the run was still busy with another run after 10 seconds of tries, and no other machine was free within **Wait for a Free Machine**. Nothing ran. | As for `no_free_machine`. If it is always the same machine, look at its `runner.log`: another run holds its runner. |
| `(machine_revoked)` | `runner_unavailable` | An administrator revoked the machine. Nothing ran on it. | Choose another machine or a pool in **Machine or Pool**, or have the machine enrolled again. |
| `(machine_released` | `runner_unavailable` | An administrator released the machine the run asked for by name, while it waited. Nothing ran. | Wait until it is enrolled again under that name, or choose another machine or a pool. |
| `(forbidden)` | configuration error | The client key does not reach that pool or machine, or it does not exist. A pool exists once a machine has enrolled in it. | Check **Pool Name** or **Machine Name** against `control machines`, enroll the pool's first machine, or make a key whose `--pools` hold it. |
| `(unauthorized)` | configuration error | RPA Control did not accept the client key: revoked, expired, or made by another RPA Control. | Make a new key with `control key create` and paste it into the credential. |
| `(policy_invalid)` | configuration error | RPA Control requires the policy hash of the n8n instance (its `RPA_CONTROL_REQUIRE_POLICY`). Not the policy file error above. | Set the instance's [policy](instance-policy.md). |
| `(rate_limited)` | `runner_unavailable` | The client key is over one of RPA Control's caps, such as runs waiting at once. Tried again within the wait. | Start fewer runs at once with this key, or give a workflow a key of its own. |
| `(not_leader)`, `(internal_error)` or `(too_many_connections)` | `runner_unavailable` | RPA Control was not available. Tried again within the wait. | RPA Control's log says why (`docker compose logs control` in the compose stack). |
| `(invalid_message)`, `(too_large)` or `(lock_lost` | `runner_unavailable` | RPA Control did not take the request: the node and RPA Control may be versions that do not match. | Update both to the same version. |
| `Could not connect to RPA Control at https://` | `runner_unavailable` | Nothing answered at the address, or `the name <host> did not resolve`. Tried again within the wait, then `Gave up after`. | Check the address, and that RPA Control runs (`docker compose ps control`). The credential's test says more. |
| `the address answers without TLS` | configuration error | The URL names a plain `http` listener or port, not RPA Control's `https://` address. | Give the one address of RPA Control, the name its certificate names. |
| `The certificate of RPA Control at https://` | configuration error | The certificate is not for the URL's host name, has expired, or its authority is not trusted. | Use the name in the certificate; for your own authority, paste its certificate in **CA Certificate**. |
| `the connection through RPA Control to machine "<name>" ended or stopped answering during the run, so its outcome is unknown` | `runner_unavailable` | Steps were sent, then the connection ended or a call got no answer: they may have run in part or in full on that machine (also in `details.machine`). n8n does not run them again by itself. | Check that machine's app before you run the steps again. |
| `no step was sent to the machine, so nothing ran` | `runner_unavailable` | The connection ended before the run began. | Run it again. If it keeps happening, read the machine's `supervisor.log` ([Windows guide](../install/windows.md#11-when-something-fails)). |
| `(the machine RPA Control gave this run)` | `runner_unavailable` | The steps hold a row target or a readTable step, and machine `<name>`, the one RPA Control gave the run, has a Windows package older than 0.3.0. Refused before the run began: nothing ran. | Upgrade the Windows package on that machine to the node's version ([Compatibility](compatibility.md#the-windows-package)), or choose a machine or a pool whose machines have it in **Machine or Pool**. |
| `Machine "<name>" did not get ready within <n> s` | `runner_unavailable` | RPA Control gave the run that machine, and its desktop runner did not answer: the machine signs its bot user in and starts the runner first. Nothing ran. | On the machine, `rpa status` and `supervisor.log` say why (the sign-in, the password, the runner) ([Windows guide](../install/windows.md#11-when-something-fails)). |
| `This client key belongs to` | configuration error | The address after `@` in the Client Key is not the RPA Control URL. Nothing was sent. | Give both the one address of RPA Control ([install](../install/rpa-control.md)). |
| `Desktop Connection is Through RPA Control: attach an RPA Control credential.` | configuration error | The node has no RPA Control credential. | Pick one on the node. |

### List Machines

List Machines ([operations](operations.md#list-machines)) fails with a configuration error, in the credential test's own
words. No message holds the client key.

| The message has | What it means | What to do |
|---|---|---|
| `This operation reads RPA Control: attach an RPA Control credential.` | The node has no RPA Control credential. | Pick one on the node. |
| `refused the client key (unauthorized)` | RPA Control did not accept the client key: revoked, expired, or made by another RPA Control. | Make a new key with `control key create` and paste it into the credential. |
| `has no machine list (not_found)` | The RPA Control is older than the node and has no machine list. | Update RPA Control to the version of the node. |
| `is busy (rate_limited)` or `is busy (too_many_connections)` | RPA Control did not answer for now. | Run it again in a minute. |
| `its replicas are changing over (not_leader)` | RPA Control runs as two replicas, and for about 15 seconds every try reached one that does not lead, which is longer than a takeover takes. With two replicas about half of the first tries reach that replica and are asked again within a fraction of a second, so this message means no replica led. List Machines, the credential test and `npx n8n-nodes-rpa machines migrate` ask the same way. A run asks again within its wait instead (`(not_leader)` [above](#through-rpa-control)). | Try again in a minute. If it stays, RPA Control's log says why no replica leads. |
| `did not answer as RPA Control` | Something else answers at that address, or a proxy in front of RPA Control rewrites the answer. | Check the RPA Control URL. |
| `Could not reach RPA Control at` ... `is it running, and is the address right?` | Nothing answered at the address: RPA Control is down, or the port is closed or wrong. | Check that RPA Control runs and the RPA Control URL. |
| `its host name did not resolve` | n8n's DNS does not know the host name in the RPA Control URL. | Check the name, and that n8n can resolve it. |
| `has a certificate n8n does not trust` | The certificate's authority is not one n8n trusts. | If your own authority made it, paste its certificate in **CA Certificate**. |
| `This client key belongs to` ... `not to` ... `(the RPA Control URL)` | The address after `@` in the Client Key is not the RPA Control URL. Nothing was sent. | Give both the one address of RPA Control, or the client key made for the URL's address. |
| `is not a client key` | The Client Key is not one: before the `@` it must start with `rpa_ck_` and have 50 characters, and what follows the `@` is its address, not part of the count. | Copy the key again from where RPA Control showed it (once), and write it as `rpa_ck_…@rpa.example.com`. |

### List Review Items

List Review Items ([operations](operations.md#list-review-items)) fails with a configuration error, in List Machines'
words ([above](#list-machines)), and two of its own. No message holds the client key. Each names RPA Queue.

| The message has | What it means | What to do |
|---|---|---|
| `has no review list (not_found)` | The service is older than the node and has no review list. | Update the service to the version of the node. |
| `refused the client key for the review list (forbidden)` | The credential holds an audit key, which only posts audit events, or a read-only key, which only reads the machines and capacity of its pools. | Use a client key that names the queues, made in RPA Queue (`control key create --queues …` or `queue-key`). |

### The machine's route to RPA Control

A Windows machine behind a proxy, or with RPA Control's CA pinned ([Proxies and the pinned CA](../install/windows-proxy.md)),
says why it cannot reach RPA Control in `supervisor.log`, in the installer's check before its first step (nothing is
changed), and in `rpa enroll` and `rpa set-route`. Runs through that machine then fail with `runner_unavailable`. No
message holds the proxy's password or a PAC file's query. "Give" below means: on an enrolled machine, with
`rpa set-route`, which needs no token and keeps the machine's name and id
([Changing the route](../install/windows-proxy.md#6-changing-the-route)); during an install or `rpa enroll`, which
changed nothing, by running it again with the setting. `rpa enroll` on an enrolled machine is refused with
`name_taken`: it is a new enrollment, with a new key.

| The message has | What it means | What to do |
|---|---|---|
| `asks for a user name and password (HTTP 407), and did not take this machine's account` | The proxy needs a user name and password, and none is set for this machine. | Give them with `-ProxyCredentialFile` or `-ProxyCredential`, and `-Proxy`. |
| `did not take the user name and password set for this machine (HTTP 407)` | The proxy refused them. | Give the right ones. |
| `asks for sign-in (HTTP 407), and no credential was sent to it` | A PAC file fetched over `http://` names the proxy: it gets no credential, since anyone on the way could change the file. | Give `-Proxy` the proxy's address, or the PAC file's `https://` URL. |
| `A user name and password go in Basic, in clear, only to a proxy given by its address` | The proxy asks for Basic, and comes from the WinHTTP settings or a PAC file. | Give `-Proxy http://host:port` and the proxy's user name and password. |
| `do not go with a PAC file fetched over http` | The installer, `rpa enroll` or `rpa set-route` refused credentials for such a proxy. Nothing was changed. | Give the proxy's address, or the PAC file's `https://` URL. |
| `A PAC URL with a query can hold a key` | `rpa enroll` or `rpa set-route` refused a `-Proxy` with a query: what follows `-Proxy` is on a command line, which process auditing records. Nothing was changed. | Put the URL in a file, on one line, and give it with `-ProxyFile <file>`. |
| `RPA Control's certificate was refused (...): it is not for <host>` | RPA Control's certificate is for another name than the one in its address. With `, and only a certificate that chains to ...` after it, the next row applies too. | Use a name the certificate is for in the address, or give RPA Control a certificate for that name. |
| `only a certificate that chains to the CA pinned for this machine` | RPA Control's certificate does not chain to the pinned CA: a proxy inspects TLS, or the certificate comes from another CA now. | Put RPA Control's host on the proxy's bypass list, or give `-ControlCa` and the new CA. |
| `the Windows trust store does not accept its chain` | No CA is pinned, and Windows does not trust the CA of RPA Control's certificate: a proxy inspects TLS, or the certificate comes from your own CA. | Put RPA Control's host on the proxy's bypass list, or give `-ControlCa` and that CA. |
| `This machine's DNS does not know <host>` | The installer's check, or `rpa set-route`: the name in RPA Control's address is wrong, or not in this machine's DNS. | Check the name, or add it to DNS or to the machine's hosts file. |
| `Nothing took the connection at <host> port <port>`, or `Check that RPA Control runs at <host> port <port>` | The installer's check, or `rpa set-route`: RPA Control does not run there, or a firewall blocks that port. | Start RPA Control, or open the port. |
| `RPA Control did not answer at this address: something else answered /healthz` | The installer's check, or `rpa set-route`: another server answers at that host and port, such as a web server or a load balancer's own page. | Check the host and port in RPA Control's address, and that RPA Control has started. |
| `The connection went through the proxy` or `through the machine's WinHTTP proxy`, then `check that this proxy lets this machine reach` | The installer's check, or `rpa set-route`: RPA Control did not answer through that proxy. | Have the proxy allow RPA Control's host and port, or give another route. |
| `The PAC file <url> set for this machine could not be used` or `names no proxy this machine can use` | WinHTTP could not fetch or run the PAC file (its error is named), or its answer has no usable proxy. The machine does not go another way. | Check that the machine can fetch the file, or give `-Proxy` the proxy's address. |
| `could not be reached (` after the proxy's name | The proxy's address or port is wrong, or the machine cannot reach it. | Check `-Proxy`, or the WinHTTP proxy (`netsh winhttp show proxy`). |
| `refused to open a connection to RPA Control` | The proxy does not let the machine reach RPA Control's host and port. | Have the proxy allow them. |
| `-Proxy, its credentials or -ControlCa cannot be used:` | The installer refused a setting before anything changed, such as a CA file that is not a root CA. | Act on the reason that follows. |
| `This machine pins RPA Control's CA` | `rpa set-route` without `-ControlCa` on a machine that pins a CA. Nothing was read or changed. | Give `-ControlCa` with the CA to pin: the same file keeps the pin, another file replaces it. To stop pinning, run `control release <name>` and enroll the machine again without `-ControlCa`. |
| `could not be reached by the route given` | `rpa set-route`: RPA Control did not answer by the new route (the reason follows). Nothing was written, and the machine keeps its route and its connection. | Act on the reason, and run `rpa set-route` again. |
| `refused the enrollment as <name>: HTTP 409 name_taken`, and `This machine is enrolled with RPA Control already` | `rpa enroll` on an enrolled machine: a new key for the name it holds. Nothing changed, and the key that enrollment made is removed again. | To change the proxy or the CA, use `rpa set-route`. To enroll the machine anew, run `control release <name>` first: it gets a new machine id. |
| `RPA Control accepted this machine as <name>`, `but connection.json could not be written` | `rpa enroll`: RPA Control took the enrollment, and the machine could not keep it. The name is now held in RPA Control. | Run `control release <name>`, then `rpa enroll` again once the reason given is fixed. |
| `cannot be used: <account> can change or replace` or `it is not on a local drive` | The installer, `Get-Rpa.ps1`, `rpa enroll` or `rpa set-route` refused the file of `-ControlCa` (`CONTROL_CA`), `-EnrollmentTokenFile`, `-ProxyCredentialFile` or `-ProxyFile`: someone other than an administrator could put another one there. Nothing was changed. | Move the file to a folder on a local drive that only administrators can change, and run the command again. |

## Work queues

The work queue operations and the RPA Queue Trigger ([operations](operations.md#work-queues)) fail with a code first:
`<code>: <message>`. On the error output, `details` has `code`, `message`, `guidance`, and `queue` or `itemId`. No
message holds a payload, a result, an error text, the lock token, the client key or any text of the service's answer.
Each message names RPA Queue, which this table calls "the service".
A missing credential, an empty or bad field (Item ID, Lock Token, Reference, a payload that is not a JSON object), and an address
the instance policy does not allow are configuration errors, found before anything is sent. An item from a test run of
the trigger has no lock token: Complete, Extend and Defer refuse it.

| Code | What it means | What to do |
|---|---|---|
| `lock_lost` | The service no longer holds the item for this workflow: the lock token is not the item's, the item was completed with another outcome, claimed again or decided by a person, or its lock ran out before an extend or a defer. A complete that was sent again and is then answered `lock_lost` fails `outcome_unknown` instead. Run Steps with **Keep Queue Item Locked** on fails `lock_lost` too when the service answers a renewal so: it stops its run at once, and its error item never says nothing was written. | Do not run the item's work again: the service may have handed it to a person (review) or to another claimer. Check it in the service. If it happens often, choose a longer **Lock Time**, or extend the lock while the bot runs (**Extend Queue Item Lock**, or **Keep Queue Item Locked** on Run Steps). With Keep Queue Item Locked, keep the service reachable from the n8n workers. |
| `outcome_unknown` | The service did not answer: an add or a defer (sent once), or a complete or an extend after 3 tries; it may or may not have applied it. Or a complete sent again after a lost answer or a server error was answered `lock_lost`: the first send may have recorded the outcome, and the item may since have gone on to another attempt or another claimer. | Do not run the item's work again from this execution: check the item in the service. An item whose outcome was not recorded goes to review when its lock runs out. Add items with a **Reference**, so adding them again skips the ones that were added. |
| `forbidden` | The client key does not name the queue, or the queue does not exist. | Ask an administrator of the service to add the queue to the key's queues (`control key create --queues`, on RPA Queue). |
| `unauthorized` | The service did not accept the client key: revoked, expired, or made by another service. | Make a new key on RPA Queue with `control key create --queues` or `queue-key`, and paste it into the RPA Queue credential. |
| `rate_limited` | The client key holds as many waiting claims as the service allows: one key serves about 100 published queue triggers. | The trigger asks again by itself. Give some workflows another client key. |
| `not_leader`, `internal_error` | The service was not available. With two replicas about half of the first tries reach the one that does not lead, and every operation and the trigger ask again within a fraction of a second. `not_leader` here means no replica led for about 15 seconds. Complete and Extend also ask again for up to 15 seconds after a server error; the trigger asks again by itself. | Try again. If it stays, the service's log says why. |
| `invalid_message`, `too_large` | The service did not take the request: the node and the service may be versions that do not match. | Update both to the same version. |
| `not_found` | Get Queue Item: the service has no such item in a queue the client key names, by its id or by its reference. On any other operation: the service is older than the node and has no work queues. | Get Queue Item: check the Item ID, or the Queue and the Reference. With On Error set to Continue (using error output), the item comes out of the error output. Otherwise, update the service to the version of the node. |
| `not_rpa_control` | Something else answers at the address, or it answered with a redirect, which is never followed. | Check the credential's URL: the service's own address. |
| `unreachable` | Nothing answered (Get Next Queue Item, which is not sent again: the items a lost claim took go to review when their lock runs out). | Check that the service runs, and the credential's URL. |

The trigger stops with the same messages; n8n shows them on the workflow and tries to start it again later
([RPA Queue Trigger](operations.md#rpa-queue-trigger)).

### The RPA Control credential's test

The test opens `/v1/connect` with the client key. No message holds the client key.

| The message has | What it means | What to do |
|---|---|---|
| `does not serve RPA Control's routes` | The full message is `The service at <at> does not serve RPA Control's routes. If it is RPA Queue, give RPA Control's address with a client key made in RPA Control.` Something answers at that address, but not as RPA Control. RPA Queue holds the work queues and no Windows machines. | Give RPA Control's address with a client key made in RPA Control (`control key create`). |

### The RPA Queue credential's test

The test reads the review list (`GET /v1/review`) with the client key. n8n shows its message, and `npx n8n-nodes-rpa setup --queue` prints it as the reason in its last
lines. No message holds the client key.

| The message has | What it means | What to do |
|---|---|---|
| `does not serve RPA Queue's routes` | The full message is `The service at <at> does not serve RPA Queue's routes. If it is RPA Control, give RPA Queue's address with a client key made in RPA Queue.` Something answers at that address, but not as RPA Queue. RPA Control holds the Windows machines and no work queues. | Give RPA Queue's address with a client key made in RPA Queue (`queue-key`). |
| `refused the client key (unauthorized)` | RPA Queue did not accept the client key: revoked, expired, or made by another RPA Queue. | Make a new key with `queue-key` and paste it into the credential. |
| `knows this client key, but it is an audit key or a read-only key` | The key does not name queues. | Make one with `queue-key <queue>` in the RPA Queue container. |
| `did not answer as RPA Queue` | Something else answers at that address, or it answered with a redirect, which is never followed. | Check the RPA Queue URL. |

## A repair that stops

Self-repair (AI Repair on Run Steps) stops before it finds the data, with `incomplete`, when:
- **it goes in circles**: the chat model did the same action on the same page a fourth time, and nothing new came of
  it since the first. The same action is the same tool on the same control, on a page that looks the same as before.
  Anything new starts the count again: a page not seen before in this repair, new rows, or a file. The third time, the
  model is told once that it is going in circles. The message starts `the repair went in circles` (`the AI went in
  circles` when it builds a bot's first steps); for desktop steps it starts with the failed step
  (`Step 3 (Click Save): … The repair went in circles: …`);
- it used **Options → Max Agent Actions** (40) or **Max LLM Tokens** (200,000): `the agent ran out of budget: …`
  (for desktop steps after the failed step, as above);
- it ran out of time (**Max Seconds**) or the run was cancelled.

Once the chat model was called, every failure of a repair ends with what it used: `It used 16 chat model calls and
66,827 tokens.` The error item has the same numbers as `details.llmCalls` and `details.llmTokens`. What to do, after a
repair that went in circles or used its limit:
1. Find the data on the site yourself.
2. Say where it is now in the **Goal** on the RPA node, for example the menu and the section's name. Or change the
   steps on the import form.
3. Run again. The new Goal or the new steps let the repair try again.

### A failed repair does not try again

Each repair can cost up to its **Max LLM Tokens**. So once a repair fails after a chat model call, the bot remembers
it, and the next runs of the same steps do not call the model: they fail as they would without AI Repair, and the
message ends `(a repair already failed for steps version 3, so AI Repair did not run: …)`. The failed repair's own
message ends `The next runs do not try AI Repair again for these steps until the Goal, the steps or AI Repair Reset Key
change.`

Any failure after a model call counts: going in circles, a limit, data not found, a proof that did not pass (also
with **Deliver Unconfirmed Rows**, whose rows still arrive that once), or the model's own error. A cancelled run, a
login the site rejected (the [login breaker](#codes) holds that) and a configuration error do not.

A repair tries again when:
- a **new version of the steps** is approved (the record is kept per steps name, version and content);
- the **Goal** changes. A Goal that is an expression counts by the expression as written, not by the text it gives
  each run: a Goal built from the date or the item's data does not let each run try again. Change the expression, or
  the reset key below;
- **Options → AI Repair Reset Key** changes: type a new value (any text, such as today's date). Type it, not an
  expression.

The record is kept where the login breaker is kept: in the workflow (its static data) and in n8n's memory, or in Redis
when the node shares its login breaker across workers (**Share Login Breaker Across Workers (RPA Redis)**, keys
`playwrightGuard:repair:…`). A desktop Run Steps has no RPA Redis slot: its record is kept in the workflow and in
n8n's memory, and in queue mode each worker remembers its own. In queue mode without Redis, each worker remembers its own failures. A repair that worked
and waits for approval also holds the next repairs in the data feed: the template turns AI Repair off while a version
waits, until someone decides or the request expires. A failed one holds them until someone acts as above.

## A control that is not there

When a browser step's control is not on the page, the run looks at the page once, after the step's own wait ran out,
and the message says what the page shows instead:
- for a click, a download or another step that presses something: the visible links and buttons, by their names;
- for a wait for a control or a text that never showed: the visible links and buttons too (a wait for a field by its
  label lists the fields);
- for a typed or chosen value: the visible fields and lists, by their labels.

At most 12 are listed, nearest in name to what the step looked for first, each cut to 60 characters, then `and N more`
when the page shows more. The look takes a few milliseconds (under 15 ms on the sample site and on a page of 400 controls); there is no second wait. It reads names only, never what a
field holds, and it does not look at a page on a site the Site Login's rules do not allow. A control inside a frame,
and a step that reads a table, get no list. A wait for a control to hide or go away keeps its own message.

The names come from the site. They are shown as text: one line, without control characters, quotes as `'` and angle
brackets as `‹ ›`, a Site Login or secret value as `[secret]`, an address without its query. Self-repair is not given
the list: it reads the page itself.

The same list is on the error item as `details.missingControls`: for each step, `step` (its number), `intent`,
`lookedFor`, `kind` (`buttons` or `fields`), `offered` and `more`.

**Files downloaded before the failure.** When a run fails `drift_detected`, `not_found`, `site_down` or `incomplete`
after earlier steps downloaded files, the error item keeps them: each as a binary under the name a successful run gives it (such as `file_5`), and listed in
`details.files` with `fileName`, `mimeType`, `bytes` and `binaryProperty`. Each passed its own step's checks; the
file of the step that failed is not there, and neither is a file that would take the run over its size limit. A run
the rules stopped (`policy_violation`, a blocked request or site), a refused sign-in and any other code return no
file. The import's replay never returns a file.

**On the import form, every missing control on the page.** The import's replay (nothing is signed yet, and it blocks
writes) also checks the later steps that act on the same page, without pressing, typing or reading anything. It goes
on through steps that type, choose or tick, and checks the next step that can change the page (a click, a key, a
download) too, then stops: what comes after it may be on another page. A step with a condition, an optional step, and
one that opens an address or signs in stop it before they are checked. After a click that is not there, nothing later
is checked, because the click may lead to another page or open a menu. For example, a form whose labels were renamed:

```
Choose 1000 in Company: No element found for Form Label "Company" on http://sandbox:8080/sap(…)/bc/gui/sap/its/webgui
after 30 s. The page shows these fields and lists: "Company Code", "From", "To". To go on, change the step's control
name to one the page shows: with Change values or Change the steps as JSON on the import form, or in the file. Steps 6, 7 and 8 were checked on this page too, without acting. Step 6 (Type into Date from) cannot
find Form Label "Date from" here either. The page shows these fields and lists: "From", "To", "Company Code". Step 8
(Click Execute) cannot find Role and Name button "Execute" here either. The page shows these links and buttons: "Run",
"Back". Step 9 was not checked: it comes after a step that can change the page.
```

A control that only shows after an earlier step of the same page (a field that appears once a list is chosen) is
listed as not there. Run Steps reports the first missing control only.
