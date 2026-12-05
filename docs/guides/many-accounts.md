# One bot, many accounts

**For:** someone building a bot. **What:** one approved bot that signs in with many accounts, and where its one-time codes come from.

Many bots sign in to the same site with one account after another: one per branch, store or client, read from a
database. One **RPA Site Login**, one approved step list and one workflow do this. The Site Login's username and
password are expressions that read each account from the item, so every item signs in as its own account.

## The shape

```
Get accounts (one row per account) → <name> (Run Steps) → Data / error output
```

A Site Login's own import form (below) hands over this shape, with **Get accounts** in place: a Data Table read that is
off, with no table picked, and a gold note. Until you turn it on, the bot runs once, with the Site Login's fallback
account. Pick your accounts' Data Table on it and turn it on, or put your own database or spreadsheet node in its
place. The RPA node gets the approved steps itself, once per run, from **RPA: Approved steps** (its **Steps From** is
**An Approved Bot**), so the items it gets change nothing there. **Get accounts** gives one item per account: the user
name, the password, and the TOTP Secret when the account uses an authenticator app. **Get accounts** reads the table
once (**Settings → Execute Once** on). The default import form hands over the RPA node without **Get accounts**, with
**Execute Once** on: put your accounts node before it, and turn **Execute Once** off on the RPA node, or it runs only
the first account. The RPA node runs the items one after the other. Keep its **Settings → On Error** on **Continue (using error output)**, as it comes.

## The Site Login, with expressions

Create an **RPA Site Login** as for one account. Then point at **Username**, click **Expression** on the **Fixed /
Expression** switch at the right of its name, and type the expression. The same for **Password** and **TOTP Secret**:

- Username `{{ $json.username ?? 'summit-ops' }}`
- Password `{{ $json.password ?? 'demo-password' }}`
- TOTP Secret `{{ $json.username ? ($json.totpSecret ?? '') : 'JBSWY3DPEHPK3PXP' }}`

The value after `??` is the **fallback**: the account used when the item has no such field. The import form needs it,
because it signs in once to try the steps and its item has no account. The TOTP Secret has no `??` fallback: the
fallback account's key is used only when the item names no account at all (the import's test run), so an account whose
row has no key gets none and stops, and never types another account's code. A key that is not a base32 authenticator
key stops that account's run before its password is typed, when its steps make a code from the key. Each field shows
`[ERROR: No path back to node]`. That is expected: there is no item until a workflow runs. Click **Save**. Keep the
sites and pages fixed: they decide what the approved steps may open and post to.

The fallback has two costs. n8n masks a password field only when it holds a plain value, so anyone who can edit this
Site Login can read the fallback password: use an account made for testing. And an item without a `username` field
signs in as the fallback account, so keep the column names exact. Each output item's `account` says which account it
signed in as. An empty TOTP Secret means that account gets no code.

## Approving the steps

One approval covers every account: a signature binds the Site Login's credential ID, not the values it holds. Give this
Site Login an import form of its own, beside the one you have, with one command (here for a Site Login named
**Sample accounts**, in the compose stack, as in step 2 of the [browser bot guide](browser-bot.md), with no API key):

```bash
docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --new-workflow --site-login "Sample accounts" --allow-private-network
```

It makes and publishes **RPA: Import and approve a bot (Sample accounts)**, with this Site Login on **Import steps** and
**Sign steps**, and prints its address: `/form/rpa-import-sample-accounts`. It does not ask about a Windows machine: a
Site Login's own form uses your project's RPA Desktop Runner when the project has exactly one. Run again, also after the
Site Login was renamed, it finds that form by the Site Login it holds and makes no second one. It signs with the same
**RPA Step Signing** key and leaves your first form as it is. Leave out `--allow-private-network` for a site on the
internet. Use this form for the bots of this Site Login: the workflow it hands over has the Site Login on its RPA node,
and its note names this form and its address. A bot is changed or signed again on the form it was approved on. Every
form lists every approved bot, so a bot opened on another Site Login's form gets a red warning on its review page:
change it on its own form. Approved there, it would run only with that form's Site Login, and its own runs would stop.

**Approval by email for this form.** Approval by email goes through **RPA: Approve by email**, and its **Sign steps**
holds one Site Login: the one the signature binds. So each Site Login whose form approves by email needs its own copy.
Import `packages/n8n-nodes-rpa/templates/approve-by-email.json` once more and rename it, for example **RPA: Approve by
email (Sample accounts)**. Follow its **Set once** note, with **Sample accounts** on its **Sign steps**, and publish it.
Then on **RPA: Import and approve a bot (Sample accounts)**, choose that copy in **Approve steps**, turn the node on,
and set `approval` to `by email` in **Settings**, as the form's **Approval by email** note says. A copy with another
Site Login on its **Sign steps** signs for that one, and the bot then does not run with this Site Login.

## Try it on the sample site

The sample site of [Your first browser bot](browser-bot.md) has three accounts: `summit-ops`, the one of that guide,
`lakeside-ops`, which always asks for a one-time code, and `harbor-ops`, which never does.

1. Make the Site Login above, with the other fields as the sample's Site Login in step 2 of the browser bot guide, and name it
   **Sample accounts**. Give it its own form with the command above.
2. On that form, upload `docs/samples/sandbox-rows.steps.json` with the name `sandbox-rows-accounts`, and choose
   **Approve and sign**. Import the workflow it hands over (**⋯ → Import → From File**). It has **Get accounts**
   between **Create run log table** and **sandbox-rows-accounts**, switched off.
3. For this try, the accounts come from a Code node in its place. Delete **Get accounts**, hover over the line between
   the two nodes, click **+**, search for `Code` and choose **Code in JavaScript**. Name it **Get accounts** and replace
   its code with this (harbor-ops gets a wrong password):

   ```js
   return [
     { json: { username: 'summit-ops', password: 'demo-password', totpSecret: 'JBSWY3DPEHPK3PXP' } },
     { json: { username: 'lakeside-ops', password: 'lakeside-password', totpSecret: 'LAKESIDE2345ABCD' } },
     { json: { username: 'harbor-ops', password: 'wrong-password', totpSecret: '' } },
   ];
   ```

4. Click **Execute workflow**. The Data output of **sandbox-rows-accounts** has two items, `account` `summit-ops` and
   `lakeside-ops`, each with the notices it read. Its error output has harbor-ops: `login_failed`, with
   `details.guidance`, which says what to do. **Log failed run** and **Write failed run row** log the failure, and the
   execution ends as failed at **Stop and Error**.
5. Execute it again: harbor-ops fails `locked_out` and tries no login, the other two run. Change its password to
   `harbor-password` in **Get accounts** and execute again: all three run.

## When the site sends a one-time code

Some sites ask for a one-time code at each sign-in. Choose where the bot gets it:

| The code comes | Use | What it needs |
|---|---|---|
| From an authenticator app whose secret key you have | the Site Login's **TOTP Secret** | the key behind the app's QR code |
| By email | the one-time sign-in code workflow, `source` `email` | a mail account n8n can read: Outlook, Gmail, or a mail API (Mailpit, in the compose stack, for a try) |
| From an authenticator app on the Windows machine | the one-time sign-in code workflow, `source` `app` | the RPA Desktop Runner (the direct connection: this way was not tried through RPA Control), and the app on that machine with an entry per account |
| To a person, by text message or a phone app | the one-time sign-in code workflow, `source` `typed` | a person who types it on a form while the bot waits |

With a TOTP Secret the run makes the code itself, and you are done (see **Codes without Windows** below). For the other three:

1. Import `packages/n8n-nodes-rpa/templates/one-time-sign-in-code.json` (**RPA: One-time sign-in code**).
2. In its **Settings**, set `source`. Whatever the source, pick **RPA: Approved steps** in **Approved Steps
   Workflow** on **Read the code from the app** (the setup command makes it). Only `app` uses that node, but n8n
   checks every node before it publishes.
   - `email`: open **Read new mail**, pick your mail account and turn the node on. In **Settings**, set `sender` to
     the address the code mail comes from, and `subjectHas` to a word of its subject. The check is by that address, so
     let this mailbox get these mails only from the site: a rule in your mail system is the stricter way. `mailFor`
     ties a mail to its login, the user name by default: see **One mailbox, many logins** below.
   - `app`: copy `docs/samples/authenticator-code.steps.json` and change the window title and control names to your
     app's. Upload it on your import form and approve it under the name in **Bot Name** on **Read the code from the
     app** (`authenticator-code`). Pick **RPA Desktop Runner** there. The runner's policy
     needs the app and `clipboardRead` ([Steps](../reference/steps.md#desktop-steps)).
     This way needs the direct connection
     ([desktop bot guide](desktop-bot.md#one-machine-on-n8ns-network-the-direct-connection)): it was not tried
     through RPA Control.
   - `typed`: nothing more.
3. In its **⋯ → Settings**, set **Save successful production executions** to **Do not save**: the code is in each
   execution. Click **Publish**.
4. On your bot's RPA node, choose it in **Options → One-Time Code Workflow**. Pick it from the list: an expression is
   refused. Choose it on your import form's **Import steps** node too, then publish the form again: an import replays
   the sign-in, and the workflow the form hands over gets it on its RPA node. The setup command does this on the import
   form and on the agent entry's **Try steps** and **Import for approval**, made or already there: add `--code-workflow
   "RPA: One-time sign-in code"` (the workflow's name). It replaces another one picked there, and says so.
5. In the bot's sign-in step, `totp` needs `"source": "workflow"`. A recording imported with **One-Time Code
   Workflow** set on **Import steps** gets it. In a step document you write it yourself.

When the bot signs in, the workflow gets the account's user name as `account`. With `typed`, open the form's address,
`/form/rpa-one-time-code` on your n8n, and type the code the site sent within 100 seconds. With many accounts, one
code workflow serves them all. For `app`, `appEntry` is the account's user name: change it in **Settings** when the
app names its entries differently. `source` may also differ per account, as an expression on `$json.account`
([Templates](../reference/templates.md#rpa-one-time-sign-in-code)).

**One mailbox, many logins.** When the code mails of several logins arrive in one mailbox, a mail that comes late could
be taken for the next login's, and on many sites each wrong code counts against the account. The one-time sign-in code
workflow takes a mail only when it came after this login asked for its code, is for this login (`mailFor`: the user name
in the mail, or the address it goes to) and was not used before. A mail that names another login counts for that login
too, so when user names are short or common words (`ops`, `admin`), set `mailFor` to the address each login's mail goes
to. When two mails fit in the same read with different codes, it takes none and stops, and the run fails `auth_blocked`
with `Several code mails arrived for this sign-in`. If the site's mails do not name the user and go to one address,
empty `mailFor` and let these logins sign in one after another, never in two workflows at the same time. After a
rejected code the RPA node asks once for a new code, and never types the rejected one again.

## Codes without Windows: the authenticator's key

When a site asks for a code from an authenticator app that runs on a Windows desktop, you can leave that desktop out.
An authenticator code is made from a key the app keeps (the TOTP secret, or seed) and the time. Give each account's key
to the Site Login, and the run makes the same code itself.

**Getting the key.**
- **When the account is enrolled.** The site shows a QR code, and usually a "Can't scan it? Enter this key instead"
  link. That text is the key (letters A to Z and digits 2 to 7). The QR code holds an `otpauth://totp/...` link with the
  key as `secret=`: paste the whole link if that is what you have.
- **By enrolling the bot as another device.** Many sites let an account have more than one authenticator. Add one
  for the bot and keep its key: the people's own apps stay as they are.
- **From the app's export,** where the app offers one (some export each entry as an `otpauth://` link). Check with the
  owner of the account before you take a key out of an app.

The TOTP Secret takes the key or the `otpauth://totp/` link for codes of 6 digits, every 30 seconds, made with SHA-1,
as most sites use. A link that asks for other codes is refused, and the message says so without the key.

**Where to keep it.** Not in a plain column of a table many people open: keep it as you keep the passwords.
- One account: the Site Login's **TOTP Secret**, a password field that n8n stores encrypted.
- Many accounts: the expression `{{ $json.totpSecret }}` on **TOTP Secret**, read from a store few people can read,
  as for the passwords (see **What it means for secrets** below).

The RPA node masks the key and every code in its outputs, logs, errors and traces. The key never enters the browser.

**Compared with an app on a shared Windows machine.** There, whoever can sign in as the bot user on that machine can
open the app and read every code, and often export its keys. The keys live in that user's profile, and are lost with
it. In the Site Login, who can read the key is who can edit that credential, or who can read the store the expression
reads from. Choose the way your security team can control best.

## Codes by email on the sample site

The sample site can send its one-time code by email, so you can try the one-time sign-in code workflow's `email` source
with the stack alone. Mailpit, in the stack already, is the mailbox: it keeps every mail, whatever the address, as a
shared mailbox would. This try also writes each account's report into the stack's exports folder.

1. Open the sample site's admin page, http://localhost:8080/admin (user `admin`, password `change-me`), and set
   **Sign-in MFA** to **Code by email**. Every account now gets a page after its password where **Send me the code**
   mails a 6-digit code to the account's own address: `ops@summit-supply.example`, `ops@lakeside-trading.example` and
   `ops@harbor-goods.example`, from `no-reply@acme-portal.example`, with the subject `Your Acme Partner Portal sign-in
   code` and the text `Hello <user name>,`. Only the newest code works. The mails show in Mailpit, http://localhost:8025.
2. On the **Sample accounts** Site Login, add `sandbox:8080/acme/verify-email` to **Pages Where the Password May Be
   Typed**: the code is typed there, and **Send me the code** posts there.
3. Import the one-time sign-in code workflow as in **When the site sends a one-time code** above. In its **Settings**:
   `source` `email`, `sender` `no-reply@acme-portal.example`, `subjectHas` `sign-in code`, and `mailFor` as it comes
   (the user name, which the mails hold). Delete **Read new mail** and add an **HTTP Request** node in its place, named
   **Read new mail**, Method GET, URL `http://mailpit:8025/api/v1/messages`. Connect it as the old one was: from the
   `email` output of **Which source?** and from **Wait, then read again**, to **Find the code in the mail**. Set saving
   as step 3 above says, and **Publish**.
4. Open **RPA: Import and approve a bot (Sample accounts)**, choose that workflow on **Import steps → Options → One-Time
   Code Workflow**, and **Publish** the form again.
5. On that form, upload `docs/samples/sandbox-email-code.steps.json` with the name `sandbox-email-code`. Its sign-in
   clicks **Send me the code** and takes the code from the code workflow (`"source": "workflow"`). The import signs in
   as the Site Login's fallback account, with a code from Mailpit. Choose **Approve and sign**, and import the workflow
   it hands over: its RPA node has the code workflow set.
6. Put **Get accounts** in place as in **Try it on the sample site** above, with the right password for all three.
7. Write each report to the exports folder: on the data output of **sandbox-email-code**, add **Read/Write Files from
   Disk** → **Write File to Disk**, with **File Path and Name**
   `/home/node/.n8n-files/{{ $json.account }}_{{ $json.files[0].fileName }}` and **Input Binary Field**
   `{{ $json.files[0].binaryProperty }}`.
8. Click **Execute workflow**. The three accounts sign in one after another, each with the code from its own mail, and
   three files appear in the `exports` folder of your checkout
   ([the exports folder](browser-bot.md#the-exports-folder)).

## A value of each account's own

A value that differs per account, such as an export password, comes from the item, as **Options → Variables** on the
RPA node: for example `exportPassword` with the value `{{ $json.exportPassword }}`. A step types it as
`{{var.exportPassword}}`; into a password field only with a `fill` with `secret: true`
([Steps](../reference/steps.md#variables)), and then it is masked like a secret in the run's logs, output and errors. An **RPA Secret Variables** credential holds one value per name, the same for every account: use it for a value
all accounts share. Like the passwords, a value in the item is in the execution's data (see **What it means for
secrets** below).

## Several exports, one sign-in

A bot that exports more than one file signs in once and runs each export in one step list. When an account does not
need every export, make the exports it may skip optional groups: on the review page, write
`9-14 exportSales` in **Steps that run only when a variable is true**. Then add `exportSales` to **Options →
Variables** on the RPA node of the workflow, from the item: `{{ $json.exportSales ?? 'false' }}`, which gives `true`
or `false`. An account with `false`, or without the field, skips steps 9 to 14 and gets no sales file, and its output's
`skippedGroups` says so. Any other value stops that account's run as a configuration error
([Optional groups](../reference/steps.md#optional-groups)).

## When one account fails

The login breaker and the run lock are kept per account: the Site Login and the user name, without case or spaces.

- A wrong password fails that item `login_failed` and opens that account's breaker. The other items run as usual.
- Later runs skip that account with `locked_out`. Correct its password in your data, and the next run tries once. If the password was right, or the account is unlocked
  now (`account_locked`), type a new **Options → Login Breaker Reset Key**: it reopens every account of this Site Login.
- A one-time code the site refused (refused twice, or the code workflow gave the refused code back) fails that item
  `auth_blocked` and opens that account's breaker too, so a scheduled bot does not type wrong codes run after run on a
  site that locks accounts. Later runs skip it with `locked_out` until you fix the code workflow and type a new
  **Options → Login Breaker Reset Key**. When no code came at all (the workflow timed out, several mails fitted, no TOTP
  Secret), nothing was typed and the breaker stays closed.
- Two runs of the same account at the same time: the second fails `busy`. Different accounts may run at the same time.
  With a work queue, the limit on runs at once decides how many run. When the items use fewer accounts than that, lower
  the trigger's **Items at Once** (100 in the patterns) to the accounts
  ([How many items at once](long-work.md#how-many-items-at-once)): a `busy` item is deferred, not failed, by the
  `queue-work-items-browser` pattern, and goes to a person after 30 deferrals.
- A breaker from version 0.1.0 stops every account until you type a new reset key
  ([n8n operator reference](../reference/operator.md#login-breaker-and-run-lock)).

## Rotating passwords

Keep the next password in a column `newPassword`. The workflow a Site Login's own form hands over reads it in the RPA
node's **Options → Variables** as `newPassword`, with the value `{{ $json.newPassword }}`; add it there yourself in a
workflow made otherwise. It is each account's own, so it is not copied into an RPA Secret Variables credential, which
holds one value: the form's last page says so. A `signIn` with `changePassword` ([Steps](../reference/steps.md#sign-in)) types it when the
site asks. The item then says `passwordChanged: true` (in `details` on the error output). Store it for that account:

1. An **If** node on both outputs of the RPA node: `{{ $json.passwordChanged === true || $json.details?.passwordChanged === true }}`.
2. On its true branch, update that account's row: match `username` to `{{ $('Get accounts').item.json.username }}`,
   set the password to `{{ $('Get accounts').item.json.newPassword }}` and empty `newPassword`.

Later items of that account in that execution fail `locked_out`, whether or not its row was updated yet, and the others
run; the next execution signs in with the new password from the row. Keep the old password until a run has signed in
with the new one.

## What it means for secrets

The passwords travel through the items. Whoever can open this workflow's executions can read them in the output of the
node that reads the accounts, and on the RPA node's error output, where n8n copies the input item into each failed item.
The RPA node masks them in its outputs, errors, logs, traces and screenshots, not in the items it is given. To limit this:

- Do not save execution data for this workflow. In its **Settings**, set **Save failed production executions** and
  **Save successful production executions** to **Do not save**, and turn off **Save manual executions**.
- Keep the passwords in a secrets store or a database that few people can read, not in a sheet that many people
  open. On n8n Enterprise, external secrets let the Password expression read each account's secret by name, so that no
  password sits in an item. Give the expression a fixed prefix, `{{ $secrets.vault['portal_' + $json.account] }}`, and keep these logins in
  a store that holds nothing else: with `$secrets.vault[$json.account]` whoever writes the items chooses which secret
  of the store is typed into the portal. n8n's project rules for a store are the only boundary
  ([Secrets from an external secrets store](../reference/security.md#secrets-from-an-external-secrets-store)).
- Keep the workflow, the Site Login and the account data in a project that only the bot's owners can open. In
  another project than the approvals, the bot reads its steps only once **RPA: Approved steps** lets it in by its id
  ([Who may call it](../reference/templates.md#rpa-approved-steps)).
- Send alerts with the fields you need, never the whole failed item: it carries the password.

Anyone who can edit the workflow or the account data can make the bot sign in with any user name and password they
choose. They still reach only the sites the Site Login allows, with the approved steps.
