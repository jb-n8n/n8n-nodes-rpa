# Steps reference

**Run Steps** runs a list of steps: browser steps for a website, or desktop steps for a Windows app. An import, an AI
repair or a person writes them, and **Sign Steps** signs them once a person approved them. This page lists every step
and its fields. [Operations](operations.md#run-steps) lists the fields of the Run Steps node itself.

There is no free-form JavaScript step: JavaScript cannot be signed or held to the list of allowed sites.

**Contents:** [Step document](#step-document) · [Browser steps](#browser-steps) · [Locators](#locators) ·
[ID Pattern](#id-pattern) · [Conditions](#conditions) · [Optional groups](#optional-groups) ·
[Allowed requests](#allowed-requests) · [Sign-in](#sign-in) · [File checks](#file-checks) ·
[Variables](#variables) · [AI Repair](#ai-repair) · [Output](#output) · [Desktop steps](#desktop-steps) ·
[Step schema](#step-schema)

## Step document

A step document is `{ name?, version?, startUrl?, steps: [...] }`, or a bare array of steps.

```json
{
  "name": "pricing-plans",
  "steps": [
    { "intent": "Open the pricing page", "goto": "https://example.com/pricing" },
    { "intent": "Accept cookies", "click": { "role": "button", "name": "Accept all" }, "optional": true },
    { "intent": "Read the plans table", "extractTable": { "table": { "css": "table.plans" }, "idPattern": "[A-Z]{2}\\d{3}" } }
  ]
}
```

Every step has an `intent` (plain words, shown in logs and errors) and one verb. Optional fields on every step:
`optional`, `when` (see [Conditions](#conditions)), `expect: { url?, heading?, visible? }`, `checkpoint`, and
`timeoutMs` (100 to 300000 milliseconds for a browser step). A top-level `interrupts` list (`{ target, click }`)
dismisses pop-ups whenever they appear. The `click` control is looked for inside the element `target` finds (or is
that element, when `target` and `click` are the same). Only when that element holds none is the first match on the page
clicked, with a warning in the log of the step during which it happened. Two more keys are chosen by the approver on
the review page and signed with the steps: `runIf` ([Optional groups](#optional-groups)) and `allow` ([Allowed requests](#allowed-requests)).

## Browser steps

| Verb | Shape |
|---|---|
| `goto` | `"https://..."`, or `{ "goto": "https://...", "waitUntil": "load" }` with `load`, `domcontentloaded` or `networkidle` |
| `click`, `check` | a locator. `check` is `{ field, checked? }`. A `click` may hold keys with `modifiers` beside it, a list of `Ctrl`, `Shift` and `Alt`, each once: `{ "click": { "text": "Beta" }, "modifiers": ["Ctrl"] }`. A Ctrl+click or Shift+click that opens a new tab is not followed. On a browser that runs on macOS, Ctrl+click is a context click, so use these on the Linux browser image or a Windows browser |
| `press` | `{ key, target? }` presses one key on `target`, or on the element that has the focus: Enter, Tab, Escape, Backspace, Delete, Up, Down, Left, Right, PageUp, PageDown, Home, End or F1 to F12, alone or after Ctrl, Alt and Shift in that order (`Shift+Tab`, `Ctrl+Enter`), or `Ctrl+A`. No key that types a character and no `{{var.name}}` in `key`: type text with `fill`. Refused on a password field. An Enter that would post a form is refused like a click on its button. An Enter that sends a search by GET passes |
| `hover` | a locator. Moves the mouse over it, for a menu that opens on hover |
| `fill`, `select` | `{ field: <locator>, value }`. `value` may be `{{var.name}}`. `fill` also takes `secret: true` (see **Typing a secret into a password field**). For `select` on a multi-select, `value` may be an array of strings, `["north", "{{var.region}}"]`: exactly those options end up selected and the others are cleared (a single string still selects one option). The array holds at most 50 values, of at most 4096 characters over all values together |
| `clickAll` | `{ target, max }` clicks every match; more than `max` matches fail the step |
| `waitFor` | `{ target?, state?, hasText?, minCount?, response? }` |
| `paginate` | `{ next, until: "absent" or "disabled", max, nextWaitMs?, each: [steps] }`. `nextWaitMs` (0 to 10000, default 1500) is how long it looks for `next` after each page |
| `extract` | `{ scope, item?, fields?, idPattern?, textMode? }` rows from a page or a list |
| `extractTable` | `{ table, idPattern? }` rows from one table |
| `screenshot` | `{ capture: "full" / "viewport" / "element", element? }` |
| `pdf` | `{ paper?, background? }` |
| `read` | `{ what: "text" / "html" / "title" / "url" }` |
| `download` | `{ trigger, via?, maxBytes?, mime?, check? }`. `check` is `{ name?, minBytes?, columns?, minRows? }` (see [File checks](#file-checks)) |
| `submit` | `{ path, host?, method?, button }` a declared write: the only write target allowed, and only while this step runs |
| `signIn` | `{ username, next?, password, submit, totp?, changePassword? }` needs a Site Login. `totp` is `{ field, submit, source?, via?, check? }`. `changePassword` is `{ detect, via?, current?, new, submit, value, signInAgain? }` (see **When a site forces a new password**) |
| `popup` | `{ trigger }` clicks a link that opens a new tab and continues in it |
| `detect` | `{ name, checks, require? }` waits for one of several elements |

Run Steps runs unsigned steps only with **Require Signed Steps** off. **Unsigned steps** may not contain `signIn`, `submit` or `download` with `via` unless **Allow Unsigned Writes** is on.
With it on, whoever can set the steps drives the Site Login. On a login page that copies typed values into the page,
they can read its password out through step outcomes. Turn it on only when everyone who can set the steps is trusted
with that credential. A `signIn` with `changePassword` and a `fill` with `secret` need signed steps in every case. To
have steps you wrote approved and signed, import them with Import Steps → **Step Document (JSON)**
([Operations](operations.md#import-steps)): steps that submit a form, download through a form, type a secret or change
a password go to approval there as written, marked not replayed.

## Locators

A locator is an object: `{ "text": "Sign in" }`, `{ "label": "Email address" }`, `{ "role": "button", "name": "Submit" }`,
`{ "testId": "submit-button" }` or `{ "css": "table.results" }`, with optional `exact`, `within`, `frame` and
`fallbacks` (other locators tried in order). In the node's fields, **Find By** picks the kind:

| Find By | Matches | Example |
|---|---|---|
| **Visible Text** (default) | An element by the text it shows | `Sign in` |
| **Form Label** | A form field by its label | `Email address` |
| **Role and Name** | An element by role (button, link, textbox, checkbox, radio, combobox, heading, row, cell, tab, menuitem) and accessible name | `button` + `Submit` |
| **Test ID** | The `data-testid` attribute | `submit-button` |
| **CSS Selector** (advanced) | A CSS selector | `table.results` |

- Visible Text, Form Label and Name match case-insensitive parts of the text. **Exact Match** (`exact: true`) makes
  the match exact and case-sensitive. Test ID and CSS match exactly as written.
- Give short button and link names **Exact Match**. A name like `Export` also matches `Export layout`, so the step
  breaks the day the page adds such a control.
- A locator must match **exactly one** element, or the step fails `drift_detected` and says how many it found. Only
  Extract Data's **Item**, a `clickAll` target and a `waitFor` with `minCount` may match many.
- To find a locator, open the page in your browser, right-click the element and choose **Inspect**. The Accessibility
  pane shows its role and name. **Copy → Copy selector** gives a CSS selector.
- **Variables in locators.** `{{var.name}}` works in the **Name** of a Role and Name locator and in a Visible Text
  locator, also in `within` and `fallbacks`, and in a desktop condition's `name`. The signed steps keep the template
  text, so the signature does not change. Anywhere else in a locator it is refused when the steps are read
  (`{{var.*}} is never rendered here`). A step that writes or signs in takes no variable in any of its locators, so a
  run variable does not steer a write. A variable whose value holds a credential secret is refused.

**Typing a secret into a password field.** `fill` and `select` do not type into a password input, except a `fill`
with `secret: true`, for a secret such as an export password on a page that is not a sign-in:

```json
{ "intent": "Type the export password", "fill": { "field": { "label": "Export password" }, "value": "{{var.exportPassword}}", "secret": true } }
```

The value must be exactly one `{{var.name}}`. The run masks it in logs, messages, errors, outputs and traces. Only
signed steps may use it, and AI repair does not write or move one. Supply the value from an
[RPA Secret Variables](security.md#secret-variables) credential, or, for a value of each account's own, from
**Options → Variables** as an expression on the item, such as `exportPassword` = `{{ $json.exportPassword }}`
([One bot, many accounts](../guides/many-accounts.md#a-value-of-each-accounts-own)). A value in the item is in the
execution's data like the rest of the item.

## ID Pattern

**ID Pattern (Regex)** is a regular expression that matches the ID every record has. When it is set, only rows whose
ID matches are kept, and duplicates are removed by ID. AI repair needs it. Not sure what to write? Paste one real ID
into regex101.com and describe its shape: digits `\d`, letters `[A-Z]`, repeats `{4}`.

| Your IDs look like | Pattern |
|---|---|
| `INV-2024-00123` | `INV-\d{4}-\d{5}` |
| `AB123456` | `[A-Z]{2}\d{6}` |
| `10482` (any number) | `\d+` |
| anything non-empty | `.+` |

In a step document, an `extract` or `extractTable` step's own `idPattern` decides which rows it keeps. Import Steps
without an **ID Pattern (Regex)** checks the rows with the one the steps state, when every step that reads rows has one
(different ones count as alternatives). The workflow the import hands over has the same **ID Pattern** on its **Run
steps**.

An invalid pattern is a configuration error: `ID Pattern is not a valid regular expression: <parser message>. Example: INV-\d{4}.`
Pattern options are capped at 500 characters. The count check is a separate option, **Stated Total Pattern (Regex)**.

## Conditions

`when` runs a step only when its condition holds. Otherwise the step is skipped, the log notes `condition not met`,
and the run goes on. It takes exactly one of `{ "visible": <locator> }`, `{ "hidden": <locator> }`,
`{ "var": "<name>", "equals": "<text>" }` or `{ "var": "<name>", "notEquals": "<text>" }`. An element condition looks
once, without waiting: put a `waitFor` before it while the page loads. A variable that is not set fails the step with
`missing input "<name>"`. There is no else: write the opposite condition on the next step.

```json
{
  "steps": [
    { "intent": "Open the reports page", "goto": "https://example.com/reports" },
    { "intent": "Pick the full report", "when": { "var": "report", "equals": "full" }, "click": { "role": "radio", "name": "Full" } },
    { "intent": "Pick the summary otherwise", "when": { "var": "report", "notEquals": "full" }, "click": { "role": "radio", "name": "Summary" } }
  ]
}
```

A variable condition is refused on `signIn`, `submit` and `download` steps, on a `paginate` that holds a `submit` or a
`download`, on a step with allowed requests (`allow`), and on the click that opens a write window. Sign Steps refuses
to allow a request on a step with a variable condition. To skip a download or an export by a value, use an
[optional group](#optional-groups). No condition may test a variable that a secret `fill` types or that
`signIn.changePassword` sets. Desktop steps take `when: { "visible": <locator> }` only.

## Optional groups

One sign-in can serve several exports, and a run can skip the ones an account does not need. On the review page, the
approver writes each group as `first-last variable` in **Steps that run only when a variable is true**, for example
`9-14 exportSales`. Steps 9 to 14 then run only when the run variable `exportSales` is `true`. The page that confirms
the approval says it in words: `Optional groups: steps 9 to 14 run only when exportSales is true. Set it in Run steps → Options → Variables: false or no value skips the group`. Each step of the
group is signed with `"runIf": "exportSales"`.

- Set the variable in **Run Steps → Options → Variables**, to `true` or `false` (any case, spaces around it are
  ignored), for example `exportSales` = `{{ $json.exportSales ?? 'false' }}` for each account. The workflow the import
  form hands over is made before the approver chooses groups: add the variable there yourself.
- `false`, or no value, skips the steps of the group: a group runs only when asked. The log notes each one `skipped`
  with `exportSales is false` (or `exportSales is not set`), the Data output's `skippedGroups` lists each skipped group
  with its steps and why, and a skipped download returns no file. Skipping never adds, moves or changes a step, and a
  write in the group is still a write.
- Any other value is a configuration error before the browser opens, whose guidance points at Options → Variables:
  `steps 9 to 14 run only when exportSales is true, and its value is neither true nor false: set exportSales to true or false in Run Steps → Options → Variables, or leave it empty to skip them`.
- A group is top-level steps that follow one another, one group per variable, never step 1 (the start page opens
  before the steps run). It never holds the sign-in, and it may
  not use a variable that a secret `fill` types or that a password change sets.
- A group that holds a check (a step with `expect`, a `waitFor`, a `detect`) may not come before a write (a `submit`,
  a `download` with `via`, a step with `allow`): skipping it would remove that write's guard. Sign Steps refuses it:
  `steps 9 to 14 include a check that guards the write at step 17: it cannot be skipped`.
- The import runs every step. A run that skips a group was not tried, and the step after a skipped group goes on from
  the page the step before the group left: start the next part with a step that opens its page.
- An import removes `runIf` from a step document; the review page fills the box from the approved version only when
  its signature fits and the steps are unchanged. AI repair is not tried on steps with groups or allowed requests
  (`allow`): a configuration error, `AI repair does not work yet on steps with optional groups (runIf) or allowed requests (allow): turn AI Repair off for these steps`.
- Browser steps only, for now.

## Allowed requests

A portal often posts to search, to export or between screens. By default only GET, HEAD and OPTIONS leave the browser,
so such a post is blocked. The import's test run finds them for you:

- **The test run.** The browser sees every request before it leaves. A write the policy blocks, from the steps' own
  sites, is stopped and recorded with the step that was running, its method, host and path (never its query or what it
  sends). A write in the background (a search that posts) is stopped and the run goes on, so one run finds several. A
  form post that would load a new page stops the run there. Nothing is sent.
- **The review page** lists each one, `Step 7 sends POST portal.example.com/export.asp`, under **Requests to allow**.
  Tick the ones the bot needs. A signed run stops at each one left unticked. When a form post that would load a new
  page stopped the run, the steps come to approval partly replayed: `Partly replayed: steps 1 to 6 ran in the import's
  test run, which stopped at step 7. … Steps 7 to 12 were not run: check them before you approve.` When the run stops
  for any other reason (a step that fails after a background post was blocked, for example), the import fails as
  before, and its message lists the requests the test run blocked. A run that passed without them says
  `the test run blocked 2 requests the steps send; a signed run stops at each one you leave unticked`. At most 50
  are listed; the page says how many more there were. Only POST, PUT, PATCH and DELETE are listed: a GET the run
  refuses (an address that reads like delete or cancel) stops the import as before.
- **Signed.** A ticked request is signed on its step as `"allow": [{ "method": "POST", "host": "portal.example.com",
  "path": "/export.asp" }]`: method, host and path exactly, no wildcards, at most 5 per step. The query string is not
  checked: the same method, host and path with any query passes. A run sends it only while that step runs (from its
  start until every request the step started is done and nothing changed for half a second, up to the step's
  timeout, so a follow-up post that comes after a slow request of the step still passes), at most 3 writes over all its allowed requests each
  time the step runs, from the page or a frame on its sites. A request the page starts later is blocked. Any other write
  fails `policy_violation`. The import's test run waits less after each step (at most 2 seconds, never for an event
  stream or a request open longer than 2 seconds); that shorter wait never closes an allowed request's window.
- **Later requests.** The test run never sends a write, so it cannot see what a page posts after the first form post.
  When a signed run is stopped by one, its error says what to add: `To allow it, sign these steps again on the import
  form and add "10 POST portal.example.com/x" under Other requests to allow`. Type that line in **Other requests to
  allow** on the review page. A POST to a site the run may only load files from cannot be allowed on a step: its error
  says so and, if it only reads, to list it under the Site Login's **Requests That Only Read**.
- **Paths that change.** A path with an id in it (`/orders/48213/export`) is allowed exactly as the test run saw it.
  The next run sends another id, is blocked, and its error names the new path. Such a request cannot be allowed here.
  When it only reads, list it under the Site Login's **Requests That Only Read** with a `*`, taken on trust.
- **Not offered:** a post in the sign-in step (add its page to the Site Login's **Pages Where the Password May Be
  Typed**), a post in a step that pages through, and a path with a hidden part.
- **With an RPA Site Login**, a ticked request must also be in the Site Login's **Forms It May Submit**, unless its
  **Approvers May Allow Requests** is on. That switch is off by default, and off for every Site Login saved before it
  existed: turn it on to let the approver decide ([Security](security.md#signing-and-approval)). Unsigned steps with `allow` need **Allow Unsigned Writes**.
- An import removes `allow` from a step document and the page ticks only what the approved version allowed, when its
  signature fits and the step is unchanged. Approval by email signs no allowed requests, so steps that came partly
  replayed, or whose test run blocked a request they send, are approved on the import form only.

## Sign-in

`signIn` types the RPA Site Login's username and password on a page listed under **Pages Where the Password May Be
Typed**, and its TOTP code when the step has `totp`.

**Two-page sign-in.** For a site that asks for the username on one page and the password on the next, `signIn.next`
is the button between them. The step types the username, clicks `next`, and types the password only when the password
field shows on a listed login page. So a rejected username stops the run before the password is typed: `login_failed`
when the site sends the username page back. An inline error on the same page times out as drift, and AI repair is not
attempted once the username was typed. A "Stay signed in?" prompt after it is an ordinary `click` step with `when`.

```json
{ "intent": "Sign in", "signIn": { "username": { "label": "Email" }, "next": { "role": "button", "name": "Next" }, "password": { "label": "Password" }, "submit": { "role": "button", "name": "Sign in" } } }
```

**After the submit.** `signIn` checks the site's answer itself. When the site sends the password page back, the step
fails `login_failed` (`account_locked` when the page says the account is locked), and the login breaker opens: later
runs stop with `locked_out` and try no login (see [Errors](errors.md)). For a site that shows its error in place,
put a `detect` step right after the sign-in, with checks named `logged_in` and `login_failed`:

```json
{ "intent": "Check the sign-in", "detect": { "name": "afterLogin", "checks": { "logged_in": { "role": "button", "name": "Sign out" }, "login_failed": { "text": "Invalid username or password" } }, "require": "logged_in" } }
```

**Pages before the code.** `totp.via` lists 1 to 5 buttons to click after the password, such as "Use a verification
code" or "Send me the code". `totp.check` lists 1 to 5 checkboxes to tick before the code is submitted, such as
"Trust this browser". A `via` button that posts a form must post to a listed login page.

```json
{ "intent": "Sign in", "signIn": { "username": { "label": "Email" }, "next": { "role": "button", "name": "Next" }, "password": { "label": "Password" }, "submit": { "role": "button", "name": "Sign in" },
  "totp": { "field": { "label": "Code" }, "submit": { "role": "button", "name": "Verify" },
    "via": [{ "role": "button", "name": "Use a verification code" }, { "role": "button", "name": "Send me the code" }], "check": [{ "label": "Trust this browser" }] } } }
```

**Code from the TOTP Secret.** By default the code is made from the Site Login's **TOTP Secret** (`"source": "seed"`).
When the steps make a code from the key, the run checks it before the browser opens: one with a character outside A to
Z and 2 to 7, or shorter than 16 characters, stops the run as a configuration error that names the problem, not the
key. Steps that make no code from it (no `totp`, or `"source": "workflow"`) are not stopped by it. When the site
plainly refuses the code (a wrong key, or the n8n host's clock off), the run stops `auth_blocked` (`the site
refused the code made from the Site Login's TOTP Secret …`) and the login breaker opens for that account, as after a
wrong password: a corrected TOTP Secret gets one try. Plainly refused means a new error shows near the code field (an
alert, an element marked as an error, or the field marked invalid), or the submit loaded a new page that shows the code
field again. A code may take up to 15 seconds to leave the code page. Anything less clear is not a refusal, so the
breaker does not open: a code field that a single-page app re-draws in place, or one still showing after those 15
seconds. The run then goes on, and fails as a changed site if the sign-in did not finish.

**Code from a workflow.** When
the code comes from somewhere else, such as an email or a desktop authenticator app, set `"source": "workflow"` in
`totp` and pick that workflow in **Options → One-Time Code Workflow**. Publish that workflow first: the node starts it
by its ID, and n8n 2.x refuses one that is not published ("Workflow is not active and cannot be executed"). The run
then fails `auth_blocked`. That workflow starts with an **Execute Workflow Trigger**, receives one item
`{ requestedAt, account }` once the code field shows (`account` is the Site Login's user name, never a secret), and
must return exactly one item whose `code` is 6 to 10 digits. Template **RPA: One-time sign-in code** is such a workflow
([Templates](templates.md#rpa-one-time-sign-in-code)). The run
waits up to **Code Timeout (Seconds)** (120). The code is masked like every secret and never appears in the output,
logs or errors. `requestedAt` is the moment the run made the site send the code: right before the password submit,
or right before the first `via` click. If the site rejects the code, the run asks for a new one once: it clicks the last
`via` button again when the code page shows it (with a new `requestedAt`), or else waits for the next 30-second code
window, and runs the workflow once more. A rejection is judged as for a code from the TOTP Secret: only a plain
refusal counts. A code the site rejected is never typed again: when the workflow
returns it a second time, the run stops `auth_blocked`. A run that stops after a refused code (refused twice, or given
back) opens the login breaker for that account, as `login_failed` does: later runs skip it until a new **Login
Breaker Reset Key**. Steps with `"source": "workflow"`
and no One-Time Code Workflow are a configuration error. The code is in that workflow's own output: in its settings,
turn off saving successful executions.

**When the site asks for another kind of code.** Without `via`, the sign-in waits up to 5 seconds after the password
for its code field. When the site moves instead to another page listed under **Pages Where the Password May Be Typed**,
and that page does not show the code field, the step waits up to its timeout and then stops `auth_blocked`: the site
asks there for another kind of code or second factor, such as a code by email for steps that type an authenticator
app's code. The message names the page, the code field the step waited for, and what the Site Login has
(`the sign-in did not finish: the site asks for another kind of code or second factor on its sign-in page …`). No code
was typed, so the login breaker stays closed, and AI Repair does not start. Change the sign-in step for what the site
asks now. On three pages the sign-in step ends without a code and the run goes on: a page that a step right after the
sign-in answers (a `when` step such as a "Stay signed in?" answer, or a check of the `detect` step that follows, which
then reports it), a page at the address of the password page (a single-page app may show the signed-in page there), and
a page that is not listed. With `via`, a code field that does not show within the step timeout is a changed site
(`drift_detected`).

**When a site forces a new password.** `signIn.changePassword` sets a new password in the same step. When `detect`
shows after the sign-in and its code, the step types the Site Login password into `current` (leave it out for a form
that asks only for the new one), the run variable named in `value` into each `new` field, and clicks `submit`.

```json
{ "intent": "Sign in", "signIn": { "username": { "label": "Email" }, "password": { "label": "Password", "exact": true }, "submit": { "role": "button", "name": "Sign in" },
  "changePassword": { "detect": { "role": "heading", "name": "Change your password" }, "current": { "label": "Current password" },
    "new": [{ "label": "New password", "exact": true }, { "label": "Confirm new password" }], "submit": { "role": "button", "name": "Change password" }, "value": "{{var.newPassword}}" } } }
```

- The output then says `passwordChanged: true`, also on the error item when a later step fails. Set the node's
  **Settings → On Error** to **Continue (using error output)** so that your workflow sees it.
- When the site sends its change page back, or does not confirm in time, the run fails `password_change_failed`. The
  login breaker stays closed.
- The change page must be listed under **Pages Where the Password May Be Typed**. Only signed steps may use
  `changePassword`. The value is masked like a secret fill.
- After a change, later items and nodes with the same Site Login and username in that execution try no login and fail
  `locked_out`.
- The node does not make up, store or save the new password. Your workflow supplies it, and stores it where the Site
  Login reads it once the output says `passwordChanged`. Keep the old value until a run has signed in with the new one.

**A change form behind a link.** Some sites send the password page back with a notice and a "Modify password" link, and
show the change form only after a click. Set `detect` to the notice and list the link in `via` (1 to 5 buttons or
links, clicked in order, each only if it shows before the first `new` field does). With `via`, the first `new` field
marks the change page: the change counts as done once it is gone, and as refused when the site sends it back. A `via`
that posts a form must post to a listed login page, and must not sit in a form with a password field.

**Sign in again after the change.** Some sites send the run back to their sign-in page once the new password is set.
`signInAgain` then signs in once more with the Site Login username and the new password, and the code when the step has
`totp`. Its `via` lists the buttons or links to click first, such as "Continue" on the confirmation page. When the site
lets the run in instead, nothing more is typed. When the site sends the sign-in page back, the run fails
`login_failed` and the output still says `passwordChanged: true`. The login breaker stays closed, so your workflow can
store the new password.

```json
{ "intent": "Sign in", "signIn": { "username": { "label": "User ID" }, "next": { "role": "button", "name": "Next" }, "password": { "label": "Password", "exact": true }, "submit": { "role": "button", "name": "Log on" },
  "totp": { "field": { "label": "Passcode" }, "submit": { "role": "button", "name": "Sign On" } },
  "changePassword": { "detect": { "text": "Your password has expired" }, "via": [{ "role": "link", "name": "Modify password" }],
    "new": [{ "label": "New password", "exact": true }, { "label": "Repeat the new password" }], "submit": { "role": "button", "name": "Next" },
    "value": "{{var.newPassword}}", "signInAgain": { "via": [{ "role": "link", "name": "Continue" }] } } } }
```

Every page where a field is typed must be listed under **Pages Where the Password May Be Typed**: the change form, and
the sign-in pages the second sign-in uses. A step that holds `via` or `signInAgain` is signed with them; steps signed
before these keys existed verify as they are.

## File checks

A `download` step can declare what the file must be. The checks are part of the signed steps, so removing or loosening
one breaks the signature. Every run enforces them.

- `check.name`: a regular expression the file name must match.
- `check.minBytes`: the smallest the file may be.
- `check.columns`: header columns the file must have, in any order, case-insensitive.
- `check.minRows`: the fewest data rows after the header.
- `mime` and `maxBytes` limit the file type and size.

Columns and rows are read from CSV, plain text (tab-delimited included) and XLSX (the sheet stored as
`xl/worksheets/sheet1.xml`, usually the first). The header is the first of the first 10 non-empty lines that holds
every required column, so a title line above the header is fine. A file that fails a check is drift: the message
starts `download check failed:`, and AI repair takes over when it is on. There is no date-range check on a file.

## Variables

`{{var.name}}` in a step is replaced with a value from **Options → Variables**, or from an
[RPA Secret Variables](security.md#secret-variables) credential for a secret. These are not n8n expressions. A value
from Options → Variables is not masked unless a secret `fill` or a `changePassword` types it (in desktop steps, every
value of 4 characters or more typed from a variable is masked). With AI repair on, the values that are not masked go to
the chat model's provider. A variable nobody supplied fails the run with `missing input "<name>"`.

## AI Repair

AI repair works on two kinds of browser steps, and on desktop steps (below): data feeds (steps that read rows with `extract`) and file downloads
(steps that download one checked file). When a step no longer matches the page, a connected chat model takes over the
same browser session, a fresh browser with no model and no writes proves the repaired steps, and the result goes to
the **Repaired Steps** output. Nothing repaired runs until Sign Steps signs it.

- A data feed needs an **ID Pattern** and an `extract` step, or empty steps (a first run, which also needs
  **Options → Name**). A file download needs exactly one `download` step outside `paginate`, no `extract`, and a check
  that names the file or its columns.
- Steps with more than one `download` step, a `download` inside `paginate`, or a `download` and an `extract` run
  without repair when AI Repair is on: AI repair cannot repair them, so the run is not refused. Data and the error
  item's details carry `repairOff` with the reason, and a changed page fails `drift_detected` with it after the
  message: `AI repair does not run on these steps: it repairs a download only in steps with exactly one download step, outside paginate, and no extract step`.
  `steps check` warns about such steps. Split them into one bot per file for a bot that repairs itself.
- The other refusals are configuration errors:
  - `AI repair does not work yet on steps with optional groups (runIf) or allowed requests (allow): turn AI Repair off for these steps`
  - `AI repair needs an ID Pattern and an extract step.`
  - `AI repair of a download needs a check on the download step that names the file or its columns (check.name or check.columns).`
  - `AI repair works only on steps that extract rows or download one file: remove screenshot, PDF, read and table steps, or turn AI Repair off`
  - `A first run needs either an ID Pattern (to read rows) or an Expected File with a file name pattern or required columns (to download a file), not both.`
- **Expected File (First Version)** seeds the checks of the download step when AI builds the first version of a
  download: File Type, File Name Pattern, Minimum Size, Required Columns and Minimum Rows.
- `submit` and `download.via` stay refused: a repair does not write, and repair is also refused after a write was sent
  in the run. For an export that posts to read (SAP is the usual one), list the endpoint under the Site Login's
  **Requests That Only Read**: the export is then a plain `download`, which repair can heal.
- There is at most one repair per workflow execution, shared by every Run Steps node in it. A sub-workflow call is its
  own execution, with its own repair. A later drift fails `drift_detected` with `AI repair already ran in this execution`.
- With no chat model connected, a changed page fails `drift_detected`: `AI repair is on but no chat model is connected. Connect one to the Model input.`
- Rows read during a repair reach Data only when the proof passed, or with **Deliver Unconfirmed Rows** on. Otherwise
  the output says `the repaired steps did not pass the proof, so the rows were not delivered (turn on Options → Deliver Unconfirmed Rows to receive them)`.
- A file downloaded during a repair reaches Data only when the proof passed. **Deliver Unconfirmed Rows** never
  releases a file: `the repaired steps did not pass the proof, so the downloaded file was not delivered`.
- An empty result never proves a repair, whatever the download step's checks allow: a file with no data rows (a CSV,
  text or XLSX file with its header only) or no bytes does not count. The chat model is told so when it downloads one
  and may set the page's choices and download again; a proof that downloads one fails
  `the proof downloaded a file with no data rows, and an empty result cannot confirm repaired steps`. A data feed's proof
  with no rows fails the same way (`a zero-row proof cannot confirm recorded steps`).
- Repaired steps keep nothing of the run that repaired them, so steps that every login shares (one run per login) still
  work for each login. A variable's value in a control's name or a step's intent becomes the variable
  (`Login as {{var.account}}`); a locator candidate that names the run's Site Login username, a variable's value
  elsewhere, or an identifier from an address the run visited (an account code, a record id, a one-time file address)
  is dropped, and a step with no candidate left is refused (`step "…" finds its control only by "…", which belongs to
  the login or the visit that wrote it, …`). The page check after the step that leads to the data keeps only the generic
  part of its address (`/export` for `/account/NF-4101/export`). A value counts only as a whole word in its own case
  (a `currency` of `EUR` leaves `Europe` alone); the same value in capitals drops a candidate but never becomes the
  variable. A variable whose value is `true` or `false`, or that drives an optional group, is not a value of the login.
  A value the approved steps' own names, texts, selectors or addresses already name stays.
- A repair may not change the file checks of the download step. The proven file is in the item's evidence, and Sign
  Steps refuses an item whose file evidence does not fit its steps (`the Repaired steps item has file evidence that does not match its steps`).
- The model sees a masked snapshot of the page, including what text fields and drop-downs hold (not password or
  credential-looking fields, and nothing on a login page), whether a checkbox or radio button is ticked
  (`checked=true`) and whether a menu or section is open (`expanded=false`), and the run's variable names and values
  that are not secret. That data goes to the chat model's provider.
- Only what leads to the data becomes a step. A click on a checkbox is recorded as a `check` step that
  sets the state the click reached, and repeated settings of one box keep the last. Exploration is cut: clicks (box
  clicks included) that end on the page exactly as it was before them, and everything after the last step that reads
  the rows or downloads the file. A repair that sets a box against an approved `check` step is refused
  (`step "…" would untick a box the approved step "…" ticks; a repair may not change what the approved steps choose`).

**Desktop steps.** AI repair works on signed desktop steps too, with the same switches: a chat model on the Model
input, **AI Repair** on and a **Goal**. When a step no longer finds its control (a button renamed, a command moved to
another menu, a new dialog in the way), the model looks at the app's window as UI Automation describes it (names,
types and ids, typed values masked) and, with **Options → Show the Model Screenshots** on (off by default), at a
screenshot of the app's windows too, and fixes the steps from there. A screenshot goes only when the approval allows
**Pictures** too (only a key-pair approval can; with an HMAC (0.2) approval no screenshot goes) and the
[instance policy](instance-policy.md#the-keys)'s `ai` is not `"text"`; with `ai: "off"`, or an approval without **AI
Repair**, no repair runs. With the instance policy's `signing.required`, no desktop repair runs either: a drift says so. A repair that fails with screenshots off says so, and who can turn them on:
- The screenshot shows every visible top-level window of the processes the run started (the app's windows, its
  dialogs and open menus), each drawn from its own content, never the rest of the desktop or another program's window, at most 1280 pixels on its longer side, with the number of each control's ref drawn on the
  controls a repair acts on (buttons, menu items, tabs, list and tree items, fields; label 12 is `e12`). Before it leaves the Windows machine, the runner covers with black boxes every password or
  credential-like field, every field the run typed into, and every control showing a secret variable's value, a
  value the run typed or a text it read from the clipboard. When the runner cannot tell where such a control is, or
  cannot read a window, that look goes without a screenshot and says why. The model still acts only through the
  refs, so every rule below holds as before. Screenshots go to the chat model only: never to an output, the Repaired
  Steps item, a log or the run's row. A chat model that does not take pictures gets the text view for the rest of
  the repair, and the repair's note says so. Turn the option off to send no screenshot at all; browser steps never
  send one.
- It may point a failed step at another control, open menus and expand items to look, and add up to 2 steps (a click
  through a new dialog). It never changes a declared write step, never moves a step that types a secret variable, and
  gives up with its reason when a fix would need either.
- Before approval it acts only in two runner modes. Exploring runs in the runner's repair mode (menus, tabs and list
  items only, nothing that reads like a write or like delete, cancel, reject or sign out, no combo box item, Escape
  only to close a menu). A changed click runs once in probe mode (at most 12 a run): a button, menu item, link, tab,
  list or tree item (no combo box item) whose name and id have no write word and do not read like delete, cancel,
  reject or sign out, in a window whose title and text have no write word. Write words exist for five languages;
  for an app in another language see [Security](security.md#desktop-runs). A command (a link, a split button, or a button or menu item that does not
  open a submenu and whose label does not end in `...`) is never clicked in a dialog, and nowhere at all while the
  runner's policy lists no write control of the app. A command outside a dialog that the policy does not list and
  whose name has no write word may be clicked twice before approval, in the repair and again in its proof: list every
  control of the app that changes data, whatever its label and including ones the recording never clicked, in the
  policy before you turn on AI repair. A partial list is not enough, because once one control is listed, any command
  that is not listed may be clicked ([Security](security.md#desktop-runs)). Anything else is added for the approver
  without being run.
- The steps go on after a fix up to the first step that is a declared write or looks like one (what the review page
  flags as a candidate write): that step's control is found and not run. Only the failed step waits its full timeout
  before the chat model is asked. While the repair runs the steps on, each waits at most 5 seconds for its control to
  appear (or twice the slowest step that passed in this run, when that is longer), so a later step that changed too
  goes to the chat model sooner. Acting keeps the step's timeout, and the proof waits the full timeout. Signing in is the one exception: right after
  a step that types a secret variable into a field of a window whose title (an exact title, not a pattern) says sign
  in, log in, login or logon, a key Enter in that same field, or a click on that window's button named Sign in, Log in,
  Login or Logon, runs, when that window then has no control whose name or id reads like a write or like delete,
  cancel, reject or sign out. Enter with no target, OK, Submit and any other button stop the run as above.
- The proof starts the app afresh on the same runner (the runner keeps itself for it for 30 seconds), replays the
  repaired steps up to that first write-like step, and only finds that one. A step the repair changed must match on
  its first locator.
- The result is version N+1 on **Repaired Steps**, with every step listed and no write marks: the approver ticks the
  writes again (see [RPA: Approve by email](templates.md#rpa-approve-by-email)). Its evidence line says which steps
  ran in the proof, where it stopped and why, and which steps the repair retargeted or added; it names no step the repair
  took out, so the approval email says what changed from the approved version where it can compare. Data gets the run's
  values and file only when the proof ran every step. The Repaired Steps item always says what the repair used:
  `llmCalls`, `llmTokens` and `costLine` (`It used 4 chat model calls and 27,321 tokens.`, with screenshots
  `It used 4 chat model calls and 31,040 tokens, about 5,464 of them for 4 screenshots.`: the provider counts
  pictures inside its input tokens, so their share is an estimate from their size). When the repair or its proof stopped
  before the last step, the item also says why: `stopReason` (one of `declared_write`, `looks_like_write`,
  `held_for_approval`, `no_write_control`), `stoppedAtStep` and `stopLine`, one plain sentence; the approval email
  repeats it. They describe the repair's own stop when it has one, else the proof's (when the repair ran every step and
  only the proof stopped); when the proof stopped earlier, or for another reason at the same step, `stopLine` says so
  too, the earlier stop first. Nothing is added when no step stopped. `no_write_control` means the runner's policy
  lists no write control of the app, so a changed command could not be clicked before approval and the repair stopped
  there instead of fixing later changes. To let it go further, list every control of the app that changes data in the
  runner's policy (a `writeControls` change file, applied with `rpa policy apply`; **Allow this app...** adds only the
  recorded buttons) and run the repair again; a partial list is not enough, as above.
  These are shown only: Sign Steps does not read them, and the signature does not cover them.
- Not tried: a run that failed after a write step ran, a control that was found but did not respond, a file whose
  checks failed, unsigned steps. Once per execution, the cost sentence, the hold after a failed repair and **AI Repair
  Reset Key** work as for browser steps. **Deliver Unconfirmed Rows** is not offered when Runs On is **A Windows
  desktop app**, and desktop steps refuse it on a node that offers it.

**Known limits.**
- AI-built and AI-repaired steps extract IDs only. Rows from those steps carry `id` and no other fields. When you need record content, write the extract step yourself (Extract Data or Run Steps fields). Repair then refuses to rewrite field extraction.
- AI repair of a download proves one checked file. It does not read the file beyond its checks.

## Output

Data: `{ url, title, status, name, version, hash, lane, confirmed, llmCalls, durationMs, llmTokens, log, rows?, files?, blockedRequests?, submitted?, passwordChanged?, skippedGroups?, repairOff?, account? }`,
plus binaries named `<verb>_<step index>` (for example `screenshot_3`, `file_5`). Desktop runs add `values` (what
`read` steps returned) and `tables` (what `readTable` steps returned, each `{ columns, rows, rowCount, hiddenColumns? }`). `account` is the user name of the RPA Site Login on the node, when one is set: with many
accounts, it says which account the item is (never the password or a code), also for steps that do not sign in. `lane` is `script` for signed steps and
`agent` for a repair. `confirmed` is `true` only when
**Stated Total Pattern** matched the row count, or after an AI repair whose proof passed. `skippedGroups` lists the [optional groups](#optional-groups) the run
skipped, each `{ name, from, to, why }`. `repairOff` says why AI Repair, though on, did not run (see [AI Repair](#ai-repair)). Take a file in the next node through `files[].binaryProperty`: the index in
its name changes when a step is added before the download, and with optional groups a skipped download leaves no file,
so `files[0]` may be another export's. The workflow the import form hands over uploads a file by its step's name and
fails when it is not there. A run never reports success when a required step failed or was skipped.

## Desktop steps

Desktop steps say `"surface": "desktop"` and name the app instead of a start URL: `"app": { "exe", "args"? }`, where
`args` (at most 50) are the arguments the app starts with, a list the runner's policy must allow exactly (`allowedArgs`). They need the
**RPA Desktop Runner** credential and n8n-nodes-rpa 0.2.0 or later. A run through RPA Control takes the **RPA Control**
credential instead ([Desktop bots through RPA Control](../install/rpa-control.md)). The runner is installed by the
[Windows package](../install/windows.md).

```jsonc
{
  "surface": "desktop",
  "name": "erp-demo",
  "app": { "exe": "ErpDemo.exe" },
  "steps": [
    { "intent": "Wait for the sign-in window", "waitFor": { "target": { "uia": { "window": { "title": "ERP Demo - Sign in" }, "path": [{ "controlType": "Edit", "automationId": "txtUser" }] } } } },
    { "intent": "Type the user name", "fill": { "field": { "uia": { "window": { "title": "ERP Demo - Sign in" }, "path": [{ "controlType": "Edit", "automationId": "txtUser" }] } }, "value": "{{var.username}}" } }
  ]
}
```

| Verb | Shape |
|---|---|
| `click`, `doubleClick` | a locator, or a row target (below) |
| `fill` | `{ field, value }`. `{{$exportDir}}` in a value types the run's export folder, for a Save As dialog. `fill`, `select` and `check` read the control back and fail when it does not show the value ([What a step checks](desktop-support.md#what-a-step-checks)) |
| `select` | `{ field, option }` |
| `check` | `{ field, checked? }` |
| `waitFor` | `{ target, state? }` with `visible` or `hidden` |
| `read` | `{ target, as }` returns the element's text in Data `values` (a check box `on`, `off` or `indeterminate`, a combo box its selected item, an empty field an empty text: [what each control reads as](desktop-support.md#what-a-step-checks)), or `{ "clipboard": true, "as": "code" }` returns the clipboard's text right after a Copy click (see below). A value of 4 characters or more that a step of the run typed from a variable reads back as `[secret]`: read an amount, a date or a number you typed from the item instead of from the app |
| `readTable` | `{ target, as, maxRows? }` returns every row of a grid, a table or a list in details view in Data `tables.<as>`: `{ columns, rows, rowCount }`, each row an object keyed by the column names (named as for `extractTable`: an empty header `column_N`, a repeated one `Name_2`). The runner scrolls a list that shows only part of its rows, reads each row by its place in the list, and puts the scroll position back; it sends no input. `maxRows` is 1 to 10000 (default 5000). More rows than `maxRows`, more than 200 columns or more than 8 MiB of cell text fail the step with a `limit:` sentence: raise `maxRows` or narrow the list with the app's own search or filter first ([Rows and grids](desktop-support.md#rows-and-grids)). Cells are masked as `read` values are. Cells of password fields and of credential-like fields or columns (a column headed Password, PIN, Token or API key) come back empty, and `hiddenColumns` lists those columns (from 0), so their empty texts are not taken for real ones. Needs the Windows package 0.3.0 or later |
| `key` | `{ key, target? }` one chord: `Ctrl`, `Alt`, `Shift` in that order, then the key, as in `Ctrl+S`. Windows-key chords, `Ctrl+Escape`, `Ctrl+Shift+Escape`, `Alt+Tab` and `Alt+Escape` are refused |
| `expectFile` | `{ pattern, check?, maxBytes?, mime? }` the file the app saved into the run's export folder, returned like a download. `maxBytes` lowers the size limit (at most 36 MiB, and never above the policy's `maxFileBytes`); `mime` lists the file types it may be, judged from its content (default CSV, plain text, PDF and XLSX) |

- **Locators** are UI Automation paths: `{ "uia": { "window": { "title": "Save As" }, "path": [{ "controlType": "Button", "automationId": "1" }] } }`,
  with `fallbacks` as in the browser. The `window` takes at least one of `exe`, `title`, `titlePattern` (a regex),
  `automationId` and `className`; each element of `path` at least one of `controlType`, `automationId`, `name` and
  `className`, and `index` (from 0) picks one of the matches under the same parent. To find one, point a UI Automation inspector (Accessibility Insights for Windows,
  or `inspect.exe` from the Windows SDK) at the control. It shows the window title and the control's type,
  `AutomationId` and `Name`.
- **Row targets.** In a grid, a table or a list in details view, the target of `click`, `doubleClick`, `fill`, `check`
  or `read` may name its row by one column's value instead of its place in the list: a path element
  `{ "row": { "column", "equals", "cell"? } }` after the conditions that find the grid. `column` and `cell` are a
  header text or a column index from 0. The runner reads the list whole, as `readTable` does (the same limits, at most
  5000 rows), and acts on the one row whose cell in `column` holds exactly `equals`: with `cell`, on that cell of the
  row, and conditions after the row look inside it (a check box in the row). `equals` compares the whole text exactly,
  case and spaces included, so a padded cell needs the padding: copy the value from a `readTable` output. A `read`
  names a `cell` and nothing after the row. No row fails `not_found` (`optional` skips the step), several rows fail
  `incomplete` with their count and never act on the first, and a column that a table read leaves out (a password or
  credential-like column such as PIN) fails `policy_violation` before any row is read, as does a read of such a cell.
  `equals` may be a `{{var.name}}` (not on a step with `write: true`); its value is in no message and no log, which
  name the condition as the steps hold it. A row condition is not allowed in fallbacks, `when`, `expect`, `waitFor`,
  `select`, `key` or `readTable`, and a target with one has no fallbacks. AI repair never changes a row step. Needs the
  Windows package 0.3.0 or later ([Rows and grids](desktop-support.md#rows-and-grids)):

```jsonc
{
  "surface": "desktop",
  "name": "line-item-vendor",
  "app": { "exe": "ErpDemo.exe" },
  "steps": [
    { "intent": "Read the vendor of the line item", "read": { "target": { "uia": { "window": { "title": "ERP Demo - Line items" }, "path": [{ "automationId": "gridResults" }, { "row": { "column": "Document", "equals": "{{var.document}}", "cell": "Vendor" } }] } }, "as": "vendor" } },
    { "intent": "Select the line item", "click": { "uia": { "window": { "title": "ERP Demo - Line items" }, "path": [{ "automationId": "gridResults" }, { "row": { "column": "Document", "equals": "{{var.document}}", "cell": "Document" } }] } } }
  ]
}
```

- **From a recorded click to a row target.** The recorder records a click in a grid as a click on that cell, found by
  the cell's name, which holds the row's place (`Document Row 2`), and with no path element for the grid when that
  name is unique in the window. The review page shows it as `Click Document Row 2`, marked *found by its row: at each
  run it acts on whatever is in that row*:

```jsonc
{
  "surface": "desktop",
  "name": "line-item-recorded",
  "app": { "exe": "ErpDemo.exe" },
  "steps": [
    { "intent": "Click Document Row 2", "click": { "uia": { "window": { "exe": "erpdemo.exe", "title": "ERP Demo - Line items" }, "path": [{ "controlType": "DataItem", "name": "Document Row 2" }] } } }
  ]
}
```

  To act on the row that holds a given document instead, replace the path. First give the conditions that find the
  grid (in ERP Demo, `{ "automationId": "gridResults" }`; a UI Automation inspector shows the grid's `AutomationId`),
  then the `row` element: the column to match, the value or variable it must hold, and the cell to act on. The review
  page then shows `Click the "Document" cell of the row of "gridResults" where "Document" is the variable document`,
  marked *variable document*, and the run needs `document` in **Options → Variables**:

```jsonc
{
  "surface": "desktop",
  "name": "line-item-by-document",
  "app": { "exe": "ErpDemo.exe" },
  "steps": [
    { "intent": "Select the line item", "click": { "uia": { "window": { "exe": "erpdemo.exe", "title": "ERP Demo - Line items" }, "path": [{ "automationId": "gridResults" }, { "row": { "column": "Document", "equals": "{{var.document}}", "cell": "Document" } }] } } }
  ]
}
```

- A locator that matches more than one visible element for 3 seconds fails `drift_detected`, and the message says what
  to add (the window, a parent with an `automationId`, or a `name`). A locator that matches nothing waits the step's
  whole timeout. A disabled control cannot take a click or a fill: target an enabled element inside it, or use keys.
- **Writes.** A step that changes data in the app is a write: `"write": true` on `click`, `doubleClick`, `fill`,
  `select`, `check` or `key`. The approver marks writes when approving (see [Security](security.md#desktop-runs)). The
  runner refuses a declared write control or gated key without it. Unsigned steps with a write need
  **Allow Unsigned Writes**.
- **Clipboard read** needs `clipboardRead` in the runner's policy and the run's window in front. It returns only the
  run's own fresh copy, at most 1000 characters, made by the app the run started within 10 seconds of the read. Put it
  right after the Copy click. The value is masked everywhere but `values`.
- **Files.** The runner policy's `maxFileBytes` (20 MiB by default, at most 36 MiB) limits an `expectFile`. A larger
  file fails `policy_violation`.
- **One run at a time.** A runner takes one run. A second run waits up to 45 seconds, then fails `busy` (through RPA Control it waits
  **Wait for a Free Machine**, then fails `(no_free_machine)`). Close any copy
  of the app left open on the machine: a step that finds its window in a copy the run did not start fails
  `policy_violation`.
- `timeoutMs` on a desktop step is 100 to 120000.
- **AI repair** works on signed desktop steps (not on a row target's step): see [AI Repair](#ai-repair).
- **Runner version.** A step set with a `readTable` step or a row target needs the Windows package 0.3.0 or later on the
  runner's machine. On an older runner it fails `runner_unavailable` before the run starts, naming the step kind and
  the version it needs, so no step of it runs.
- **Not there yet** for desktop steps (what works per technology: [Desktop support](desktop-support.md)): a replay before approval of an import, an RPA Site Login, row checks, pop-up
  handlers (`interrupts`), loops, right-click, scroll, drag and hover, `when` on hidden elements or variables, a
  screenshot step, putting a file on the machine, and more than one app per run.

## Step schema

`packages/engine/schema/steps.schema.json` is a JSON Schema (draft-07) of the step document, browser and desktop, for
autocomplete and checks in an editor. The published package carries a copy at `dist/schema/steps.schema.json`
(https://unpkg.com/n8n-nodes-rpa/dist/schema/steps.schema.json). Map it in the editor settings, not with a `$schema`
key, because Run Steps refuses keys it does not know. In VS Code, `json.schemas` in `.vscode/settings.json`:

```jsonc
"json.schemas": [{ "fileMatch": ["*.steps.json"], "url": "./packages/engine/schema/steps.schema.json" }]
```

The schema checks what Run Steps checks, except nine rules it cannot express: that a regular expression compiles,
that `detect.require` names one of the checks, that a document without `startUrl` begins with an absolute `goto`, that
`startUrl` parses as a URL whose host has at most 512 characters (and the schema is stricter than Run Steps in one case:
it refuses `http:host` without the two slashes), lengths counted in UTF-16 units and a lone UTF-16 surrogate in `name`,
that no value uses a `{{$...}}` template, that no `when` tests a
variable that a secret `fill` types or that `signIn.changePassword` sets, the rules of optional groups across steps
(one group per variable, steps that follow one another, no check before a later write), and that objects and lists
nest at most 64 levels deep. For a desktop step set, two
more: that no two `read` or `readTable` steps share an `as`, and that a step with `write: true` holds no `{{var.name}}` in its
locators. And three of a row target: that its row condition comes after a condition that finds the grid, that a path
holds one, and that a `read` of a row names a `cell` and has no condition after the row. `npx n8n-nodes-rpa steps check <file>` runs every check offline, as Import steps reads the document.
