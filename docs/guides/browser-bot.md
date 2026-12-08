# Your first browser bot

**For:** someone building a bot. **What:** a first browser bot, from an empty computer to an approved bot that runs on a schedule.

This guide starts n8n with the RPA node, a browser and a sample site on your computer. Then it gives n8n a first bot:
one that signs in to the sample site, runs a report and returns it as a CSV file. You read its steps and approve them
on a form, and n8n runs them. The first bot needs no AI model and no email server. It takes about 15 minutes. You need
Docker with Compose, `openssl`, and a copy of this repository.

The sample site is the **sandbox**: a small site in this repository that changes its layout when you ask it to. Steps
1 to 5 are Part 1. [Part 2](#part-2-let-it-repair-itself) adds an AI chat model, so that a bot repairs itself when the
site changes. To move a bot you already have instead, see [Move a bot](move-a-bot.md).

In short, for any site: record the work with Chrome's Recorder, write the steps, or let a chat model build the first
version from a goal. Upload it on the import form, approve it, and run the workflow the form gives you. Then let it
repair itself when the site changes.

## 1. Start n8n and the browser

In the repository folder, run the quick start script. The first build takes a few minutes:

```bash
./quickstart.sh
```

It does steps 1 and 2 of this guide in one go:
- It writes `.env` with two separate random values, each when `.env` has none yet: `BROWSER_TOKEN`, the password
  n8n uses to reach the browser, and `N8N_ENCRYPTION_KEY`, the key n8n encrypts its credentials with. A value that is
  in `.env` already stays as it is. When it writes a value, it makes `.env` readable by you only.
- It runs `docker compose up --build -d` and waits until n8n is ready.
- It creates n8n's owner account, when n8n has none yet. The email is `owner@example.com`, or the one in
  `RPA_OWNER_EMAIL` (`RPA_OWNER_EMAIL=you@example.com ./quickstart.sh`). The password is random and made for this
  account alone. The script writes both to `n8n-owner-login.txt` in the repository folder, which only you can read,
  and prints where the file is, never the password. Sign in to n8n with them.
- It runs the setup command of [step 2](#2-set-up-the-import-form-with-one-command), whose output ends with the
  import form's address.

Run it again at any time: it keeps the values in `.env`, and an n8n that has an owner account already keeps it.
Then go on to [step 3](#3-import-the-sample-bot-and-approve-it). The rest of this step and step 2 say what the script
did, for when you do it by hand.

The stack runs:
- n8n with the RPA node installed, at http://localhost:5678
- the browser, behind a token check, at `ws://browser:3000/` inside the stack
- the sandbox site at http://localhost:8080
- Mailpit, an inbox for approval emails, at http://localhost:8025 (Part 2 uses it)
- RPA Queue, the work queue service, at `https://rpa-queue` inside the stack. This guide does not use it
  ([RPA Queue: install](../install/rpa-queue.md))
- the exports folder: `exports` in the repository folder, where a workflow's **Write File to Disk** writes

If port 5678 is taken, set `RPA_N8N_PORT` in `.env` (see `.env.example`): n8n and the addresses in its forms and
approval links then use that port.

### By hand

In the repository folder, write the two keys the stack needs, then start it:

```bash
test -f .env || (
  umask 077
  echo "BROWSER_TOKEN=$(openssl rand -hex 32)" > .env
  echo "N8N_ENCRYPTION_KEY=$(openssl rand -hex 32)" >> .env
)
docker compose up --build -d
```

`BROWSER_TOKEN` is the password n8n uses to reach the browser. `N8N_ENCRYPTION_KEY` is the key n8n encrypts its
credentials with. They are two separate random values, each from its own `openssl rand`, and neither is used for the
other's purpose. `umask 077` makes `.env` readable by you only. `test -f .env ||` writes the keys only when there is no
`.env` yet: new keys over a stack that runs would leave n8n unable to start with the credentials it saved.
`./quickstart.sh` goes one key at a time instead: it adds each key `.env` lacks, such as the empty ones of a copy of
`.env.example`, and keeps the others. Keep `.env`: without the same key, n8n cannot read the
credentials it saved. If you change `BROWSER_TOKEN` later, the **RPA Browser** credential still holds the old one:
paste the new token into that credential in n8n (the command of step 2 says that it kept the old one). A stack
started before `N8N_ENCRYPTION_KEY` existed has its key in the `n8n_data` volume, and n8n then refuses to start with a new one
(`Mismatching encryption keys`). Print the old key with
`docker run --rm -v n8n-rpa_n8n_data:/data:ro --entrypoint cat n8n-rpa/n8n:local /data/config` (with another project
name, see below, put it in place of both `n8n-rpa`) and put its `encryptionKey` into `.env`, or start fresh with
`docker compose down -v`, which deletes the stack's workflows and credentials.

Then open http://localhost:5678 and create the owner account. If the page does not show the setup form yet, n8n is
still starting: reload after a minute. When n8n offers its own Assistant, choose **Set up later in Settings**.

### A second copy beside another

To run a second copy of the stack on the same computer, for example a new checkout beside the one you use, give it its
own project name and ports in its `.env` before its first `docker compose up`:

```bash
COMPOSE_PROJECT_NAME=rpa-second
RPA_N8N_PORT=48900
RPA_SANDBOX_PORT=48901
RPA_MAILPIT_PORT=48902
```

Then run `./quickstart.sh` in that copy's folder: it adds the two keys to these lines.
The project name names its containers, volumes, networks and the images it builds, so the two copies share none of
them. Docker Compose reads `.env` for every command, so the commands in these guides, such as
`docker compose exec n8n …`, work as written when you run them in that copy's folder. The addresses change with the
ports: n8n at http://localhost:48900, the sample site at http://localhost:48901, Mailpit at http://localhost:48902.
The addresses the browser uses inside the stack, such as `http://sandbox:8080`, stay as they are. `RPA_BROWSER_PORT`
is the browser gate's port, for `docker-compose.dev.yml`.

### The exports folder

n8n's **Read/Write Files from Disk** node may use one folder only: `/home/node/.n8n-files` inside n8n. The stack
mounts the `exports` folder of your checkout there (another folder: `RPA_EXPORTS_DIR` in `.env`). **Write File to
Disk** does not make folders: write to `/home/node/.n8n-files/<file name>`, or make the folders under `exports`
first. On Linux, n8n writes as user 1000; if your user is another, run `sudo chown 1000 exports` once.

## 2. Set up the import form with one command

The **import form** is an n8n form where you upload a bot, read its steps and approve them. One command sets it up. It
runs inside the n8n container, where the package is installed already, and works through n8n's own command line: it
needs no API key. `./quickstart.sh` runs it for you, last. By hand, run it in the repository folder. The first part of
the line hands it the browser token from `.env`:

```bash
RPA_BROWSER_TOKEN="$(sed -n 's/^BROWSER_TOKEN=//p' .env)" docker compose exec -e RPA_BROWSER_TOKEN n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/ --sample-site
```

It waits until the form answers, then about 30 s more, because a running n8n takes up what its command line published
on its own cycle. Then it prints:

```text
Setting up n8n for RPA through n8n's own command line: no API key is needed.
Waiting 30 s: the running n8n takes up what its command line published on its own cycle (up to about 20 s).
Made "RPA Step Signing", "RPA Step Verification", "RPA Browser", "RPA Site Login (sample site)" and the form "RPA: Import and approve a bot".

The import form is ready.
  Sign-in:    your n8n login. The first time, n8n asks whether the form may use it: choose Allow access.
  Approvers:  you@example.com. Only the n8n users on "Sign steps" → Approver Allowlist may approve: add others there in n8n.
  Private network: on. Imports may open sites on this computer or your own network, and the workflow the form hands over has it on too.
  Signing key: a key pair made by this run, Key ID approvals-<date>-<first 6 characters of the fingerprint>, fingerprint …. Its private key is in "RPA Step Signing" (id …), on "Sign steps" only; n8n never shows it. Its public key is in "RPA Step Verification" (id …), which the workflows the form hands over check approvals with (Run steps never holds RPA Step Signing). If your instance policy lists trusted keys (signing.trustedKeys), add this one: npx n8n-nodes-rpa keys trust … --policy-file <the policy file>
  Agent entry: "RPA: Coding agent access" (id …), for a coding agent through the n8n MCP (the only RPA workflow it sees).
Next: open the address below. Upload a bot file (an RPA recording, a UiPath project, a Chrome Recorder export, Playwright code or a step document), name the steps and submit. Then review the steps and approve them.
  Address:    http://localhost:5678/form/rpa-import
```

Keep the address. It ends in `/form/rpa-import`, or in a long id when another form in your n8n has that address
already (the command says so).

What it made. A **credential** is where n8n keeps an address or a key, with its secret. **RPA Browser** holds the
browser's address and token. **RPA Step Signing** holds the private key of a key pair, which marks steps as approved;
it is on **Sign steps** only. **RPA Step Verification** holds its public key, which checks approvals and cannot make
one: the bot runs only steps whose signature it verifies. **RPA Site Login (sample site)** is the sample site's **Site Login**: the credential
for one site, with its username, password and one-time code secret, and the pages the bot may open. The bot types the
password only on the pages listed there; the steps do not contain it, and the bot masks it in its logs. It holds the
sandbox's sample values, not real secrets: Login Page URL `http://sandbox:8080/acme/login`, Username `summit-ops`,
Password `demo-password`, TOTP Secret `JBSWY3DPEHPK3PXP`, Pages Where the Password May Be Typed
`sandbox:8080/acme/login` and `sandbox:8080/acme/mfa`, and Requests That Only Read `POST sandbox:8080/sap*/bc/gui/sap/its/webgui`
(the sample site's SAP pages post a form to show every screen; a run may not post anything else unless the Site Login
lists it or the approver allows it on the review page), and **Approvers May Allow Requests** on. The workflow
**RPA: Import and approve a bot** has that Site Login on its nodes **Import steps** and **Sign steps**, with you (the
n8n owner) as its approver. The command also makes and publishes **RPA: Approved steps**, which the workflow the form
hands over calls for the approved steps. `--sample-site` also turns on **Allow Private Network**, because the sandbox is on your own
network: a bot opens private addresses only with this on. For your own site, see **Your own site** below. `--verbose`
prints every step the command takes.

Run the command again at any time: it reuses what is there. Through n8n's command line, as here, it changes nothing in
an **RPA Browser** you have: change its address and token in n8n. On a form there already, such as one the
[desktop bot guide](desktop-bot.md) made, it sets the RPA Browser, the Site Login and **Allow Private Network** only
where the form has none. After an upgrade it lists what differs from this version's form and asks
`Update this form to this version? (y/N)`. Its other options, the way with an API key, and why n8n's backup is the only
copy of the signing key: [The setup command](../reference/operator.md#the-setup-command).

## 3. Import the sample bot and approve it

The sample bot is the file `docs/samples/sandbox-line-items.steps.json` in this repository: a **step document**, the
steps written as JSON. It signs in, opens the sandbox's SAP report screen, runs the line item report for company code
1000 and September 2026, and exports it as a CSV file.

1. Open the form's address in the browser where you are signed in to n8n. The first time, n8n asks whether the form
   may run with your n8n login: choose **Allow access**.
2. In **Bot file**, choose `docs/samples/sandbox-line-items.steps.json`. Leave **Source (optional)** as it is. In
   **Name for the steps**, type `sandbox-line-items`. Click **Submit**.
3. The import runs the steps once and then again in a fresh browser, to prove them. This takes about half a minute.
   The next page lists the steps, says where the bot signs in, and shows the proof: `downloaded
   "LINEITEMS_1000_2026-09-01_2026-09-30.csv"`. The page builds each step's sentence from the step itself. A
   step's own description stands beside it in grey, as `(the author calls it: …)`, and in red when it names another
   action or site, or a value the step does not hold: read the red ones twice. The sample shows none. Under the steps, **AI Repair** (ticked to start: a chat model may propose changed steps, which run only after a person approves them) and **Pictures** (unticked to start: an AI repair may send screenshots of the app windows to the chat model, secrets covered; browser steps never send any) say what the approval allows: a key-pair approval signs both choices with the steps. Under **Decision**, choose **Approve and sign**, then **Submit**.
4. The last page says `Approved and signed: sandbox-line-items version 1 is now the version that runs under that name.` Your
   browser downloads `sandbox-line-items.workflow.json`, the workflow that runs the bot.

If the last page says `Nothing to approve`, it names the problem:

| You see | What to do |
|---|---|
| `browser_unavailable: Could not connect to the browser server at ws://browser:3000/. ...` | Start the browser: `docker compose up -d browser`. |
| `browser_unavailable: The browser server at ws://browser:3000/ refused the token. Check the Token in the RPA Browser credential.` | Copy the value after `BROWSER_TOKEN=` in `.env` into the RPA Browser credential's **Token**. |
| `policy_violation: Blocked: sandbox:8080 resolves to a private network address. ...` | Turn on **Options → Allow Private Network** on **Import steps** of **RPA: Import and approve a bot** and **Publish** it again, or run step 2 with `--allow-private-network` before the workflow exists. |

## 4. Run it

1. In n8n, create a workflow, choose **⋯ → Import → From File**, and pick the downloaded
   `sandbox-line-items.workflow.json`.
2. The RPA node is named **sandbox-line-items**. Its **RPA Browser**, **RPA Site Login** and **RPA Step Verification**
   are already picked: the import form passes on the ones it used. Check them. The other slot, **RPA Secret Variables**,
   stays empty for this bot. Its **Steps From** is **An Approved Bot**: on each run it gets the approved version of
   `sandbox-line-items` from **RPA: Approved steps**, already picked in **Approved Steps Workflow**.
   **Options → Allow Private Network** is on, because the import had it on.
3. Click **Execute workflow**. The run signs in, runs the report and exports it in a few seconds. Open the RPA node:
   its output holds `LINEITEMS_1000_2026-09-01_2026-09-30.csv`, with a **View** and a **Download** button.

Each run writes one row to `playwright_runs`, a table in n8n's Data Tables (**Log run**). A failed run writes its
error code there (**Log failed run**) and then stops at **Stop and Error**, so it shows as failed under **Executions**.
After a failed run, open the RPA node: the failed item on its error output has `details.guidance`, which says what
to do. **Stop and Error** and the run log's row show it too.

## 5. Run it on a schedule

Open **On a schedule**, set the time, turn the node on, and **Publish** the workflow. The node is off in the workflow
the form hands over, so that **Execute workflow** runs the bot at once without asking which trigger to use.


**When the site changes.** To see it, open http://localhost:8080/admin (user `admin`, password `change-me`) and set
**Report screen** to **Renamed labels**: the sandbox renames Line Item Report to G/L Line Items, Execute to Run and
Export to Download spreadsheet. Run the bot again. It fails `drift_detected` at the first control it cannot find,
and the message says what the page shows instead:

```
Click Line Item Report: No element found for Role and Name button "Line Item Report" on
http://sandbox:8080/sap(…)/bc/gui/sap/its/webgui after 30 s. The page shows these links and buttons: "G/L Line Items",
"Enter". The page no longer has that control. To go on, change the bot on the import form, or let self-repair fix it
if it is set up (AI Repair on the RPA node).
```

There are two ways on:
- **Change the bot on the import form.** Open the form, leave **Bot file** empty, type `sandbox-line-items`, choose
  **Change values**, and in `3. Click: control name` type the name the message listed (`G/L Line Items` in place of
  `Line Item Report`). The import runs the changed steps once. When a control is still not there, its page
  names what it shows instead, and the steps after it that act on the same page are checked too, without acting:
  one replay names every renamed field of a form. The sandbox's three labels are on three pages (each click opens
  the next), so each replay names the one on the page it reached and says to change the step's control name to one
  the page shows; open the form again and change that name on the values page. A step's description that quotes the old
  name gets the new one too (`Click G/L Line Items`). The review page shows a description beside what the step does
  when it says something else (grey, or red when it quotes a value the step does not hold); what runs is the step.
- **Let it repair itself**, with a chat model: [Part 2](#part-2-let-it-repair-itself).

[Errors](../reference/errors.md#a-control-that-is-not-there) says what the list holds. The bot you approved now
expects the renamed labels, so leave **Report screen** on **Renamed labels** while you use it. To try it again, set
**Report screen** back to **Baseline**: the bot fails the same way, and the message lists the old names to change
back to.

**A bot that reads rows.** `docs/samples/sandbox-rows.steps.json` signs in and reads the sample site's notices. Import
it as in step 3, with the name `sandbox-rows`. Run its workflow as in step 4.
The RPA node returns one item with a `rows` list: one entry per notice, with its `id`, `Bulletin`, `Date`, `Type`,
`Models` and `Summary` (the title and text). For one item per row, add n8n's **Split Out** node after it, with
**Fields To Split Out** `rows`. A bot that reads rows is a step document whose `extract` or `extractTable` steps each have an
`idPattern`, the shape of the ID every row has ([Steps](../reference/steps.md#id-pattern)). The import checks the rows
with it, and the workflow it hands over does too.

**Your own site.** Make its Site Login in n8n: **+ → New credential → RPA Site Login**, with the fields the sample's
has (above), for your site. n8n names it **RPA Site Login account** and says `Connection tested successfully`: the
test checks the fields, not the password, so a wrong password shows on the first run. Then give the import form that
Site Login: run the setup command of step 2 with `--new-workflow --site-login "RPA Site Login account"` in place of
`--sample-site`. It makes a form of that Site Login's own, beside the sample's, and prints its address. Add
`--allow-private-network` only for a site on your own network. Record the site with Chrome's Recorder (DevTools → Recorder, then Export as JSON)
and upload the export on that form. A recording that downloads a file needs the file's name or columns on the page **The file it
downloads**, which the form shows for every upload but a step document or an RPA recording. A recording made on the sample site in your own browser holds `localhost:8080`: change it to `sandbox:8080` in the file
before you upload it, because the bot's browser runs inside the stack, where the sample site is named `sandbox`.
[Move a bot](move-a-bot.md) covers recordings, Playwright code, UiPath projects and step documents.

**Where else the browser can run.** For your own n8n, install the node from **Settings → Community nodes → Install**
(package `n8n-nodes-rpa`) and give the setup command the browser's address with `--browser-url`. The browser runs from
the `rpa-browser` image, on Kubernetes or Amazon ECS, as a hosted service, or on a Windows machine n8n connects to
directly (`-WithBrowser`), not on one that dials out to RPA Control:
[Where the browser runs](../reference/operator.md#where-the-browser-runs).

To check the browser on its own, import `packages/n8n-nodes-rpa/templates/example-hello-world.json`, pick the RPA
Browser on both RPA nodes and click **Execute workflow**: **Screenshot example.com** returns a PNG, and **Extract the
sandbox table** returns three items, the first `{ Code: "SKU-1001", ... }`. The sample bot needs the compose stack's
n8n: the name `sandbox` in its addresses exists only inside the stack. For an n8n outside the stack,
`docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d browser sandbox` publishes the browser at
`ws://127.0.0.1:3000/`. The setup command turns on **Private Network Endpoint** in the RPA Browser credential for a
`ws://` address like this one.

## Part 2: Let it repair itself

A site changes its layout, and a recorded bot breaks. With an AI chat model, a bot can repair itself: the model finds
the new way through the site, a fresh browser proves the repaired steps, and a person approves them by email before
they run. This part builds a second bot from a goal written in plain words, the self-healing data feed, and then
changes the sandbox. It uses what Part 1 made: the RPA Browser, the Site Login and the signing key.

## 6. Add a chat model and an email server

Create these credentials:
- **Anthropic** (or another chat model n8n supports): your API key. The model writes the bot's first steps and
  repairs them when the site changes. It sees the pages, never the Site Login's password.
- **SMTP**: Host `mailpit`, Port `1025`, SSL/TLS off, no user or password. Mailpit catches the approval emails.

## 7. Import the two workflows

1. Import `packages/n8n-nodes-rpa/templates/approve-by-email.json` (**RPA: Approve by email**). Follow its green
   **Set once** note: the SMTP credential on the six email nodes, RPA Step Signing and RPA Site Login on **Sign steps**
   and **Check the approved version**, and one approver address, such as `approver@example.com`, in **Settings → approver** and in **Sign steps → Approver
   Allowlist**. Click **Publish**.
2. Import `packages/n8n-nodes-rpa/templates/example-scheduled-bot.json`
   (**RPA example: Scheduled bot with self-repair**). Follow its **Set once** note: RPA Browser, RPA Site Login and RPA
   Step Verification on **Run steps**, your model credential on **Chat model**, the SMTP credential on **Alert on failure**,
   **RPA: Approve by email** in **Approve steps**, and **RPA: Approved steps** in **Get pending** and in **Run steps →
   Approved Steps Workflow**. In **Run steps**, open **Options** and turn on
   **Allow Private Network**.

## 8. Build, approve and repair

1. In the data feed, click **Execute workflow**. There are no steps yet, so the chat model explores the sandbox for a
   minute or two, signs in, finds the bulletins the **Goal** describes, and writes steps. A fresh browser then runs
   those steps again without the model to prove them.
2. Open Mailpit (http://localhost:8025). The first email shows what the steps do, the sites they open, and the proof.
   The second asks for your decision: click **Review and decide**, leave **AI Repair** and **Pictures** as they are, choose **Approve and sign** and submit. The steps are signed and saved in the `playwright_steps` Data
   Table as version 1.
3. Execute the data feed again. The output shows `lane: "script"`, `version: 1` and `llmCalls: 0`: the bot ran the
   approved steps without the model. Every scheduled run takes this path.
4. Change the site: open http://localhost:8080/admin (user `admin`, password `change-me`) and click **Shuffle (random
   release)**. Execute the feed again. The run repairs itself and sends version 2 for approval. The review email lists
   every step of version 2 (a description the model wrote reads "the AI describes it as", one the repair kept "as
   approved in version 1") and what changed from
   version 1, in the words of the import's review page. After you approve it, the next run uses it. A run while
   version 2 waits fails, and its message names version 2 and says to approve it from the approval email.
   A repair that does not find the data stops: when it goes in circles, or at its limits (**Max Agent Actions**, **Max
   LLM Tokens**). Its message says how many chat model calls and tokens it used
   ([A repair that stops](../reference/errors.md#a-repair-that-stops)). The next runs then do not call the model for
   the same steps: change the Goal, approve new steps, or type a new **AI Repair Reset Key** in the RPA node's Options
   to let it try again.

To run the feed every 6 hours, **Publish** it. Replace **Send data to destination** with where the data should go, such
as a spreadsheet or a database node. To let the first bot repair itself too, its RPA node's note lists the three
changes.

## Next

- Your own site in the data feed: copy it, then change on **Run steps** the **Bot Name**, the Site Login, the
  **Goal** and **Options → ID Pattern (Regex)** ([Templates](../reference/templates.md#rpa-example-scheduled-bot-with-self-repair)).
- What each operation and step does: [Operations](../reference/operations.md), [Steps](../reference/steps.md).
- When a run fails: [Errors](../reference/errors.md).
