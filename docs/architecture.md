# Architecture

**For:** everyone, and security reviewers first. **What:** the parts of RPA for n8n, who connects to whom, and which
part holds which key.

Every arrow in the diagrams is a connection that one part opens to another; the label says what travels over it.
Inside the two workflow boxes of the first diagram, an arrow is the order of a workflow's nodes, and the dotted line
joins the chat model node to the RPA node that uses it.

## The whole system

```mermaid
graph TD
  subgraph RUNWF["n8n workflow: runs the bot for each queue item"]
    direction LR
    TRIG["RPA Queue Trigger: one run for each queue item"]
    NODE["RPA node: runs a bot's approved steps"]
    MODEL["Chat model node: repairs steps"]
    REST["Your other nodes: record the result, notify people"]
    TRIG --> NODE --> REST
    NODE -.- MODEL
  end
  subgraph ADDWF["n8n workflow: adds the work to a queue"]
    direction LR
    START["A trigger: schedule, webhook, form"]
    ADD["RPA node: Add Queue Items"]
    START --> ADD
  end
  RUNWF -- "repair requests" --> PROVIDER["The model's provider"]
  RUNWF -- "token" --> BROWSER["Browser service"] --> SITES["Websites"]
  RUNWF -- "client key" --> CTRL["RPA Control: Windows machines"]
  RUNWF -- "claims items, queue client key" --> QUEUE["RPA Queue: work queues"]
  ADDWF -- "adds items, queue client key" --> QUEUE
  QUEUE -- "read-only client key: counts of a pool's machines, only with pool following" --> CTRL
  CTRL ~~~ WIN["Windows Server machines"]
  WIN -- "dial out on 443, machine key" --> CTRL
  QUEUE & CTRL -- "signed audit events" --> SIEM["Your SIEM"]
  QUEUE & CTRL --> PG[("PostgreSQL: one database for each service")]
```

The direct connection to one Windows machine is left out of this picture; it has [its own section](#the-direct-connection).

**Approval** is not in the picture. A person approves every version of a bot, on the import form or by email, before
it runs as an approved version ([Steps, approval and self-healing](#steps-approval-and-self-healing)). With
**Require Signed Steps** off (it is on by default), Run Steps also runs unsigned steps, under the narrower limits in
[Browser runs](reference/security.md#browser-runs).

**n8n.** A bot is a workflow of yours. A trigger starts it: any n8n trigger, or the **RPA Queue Trigger**, which starts
one run for each item of a work queue. The **RPA** node runs the bot's approved steps, and your other nodes do what
follows, such as recording the result or telling a person. With a work queue there are two workflows, as in the
picture: one adds items with **Add Queue Items**, and the other starts on the RPA Queue Trigger and runs the bot.
Without a work queue a bot is one workflow, and its own trigger starts the RPA node.

Everything a bot is lives in your n8n: the **RPA** node, the **RPA Queue Trigger**, the credentials, and two
Data Tables (n8n's built-in tables), `playwright_steps` (each bot's approved, signed versions) and `playwright_runs`
(the run log). Some parts can only be workflows: n8n lets only its own Data Table nodes write to Data Tables, passes a
person's n8n sign-in only to its own form nodes, and shows agents only workflows through its MCP. So the setup command
installs **RPA: Import and approve a bot** (the form where a person reviews and approves a bot),
**RPA: Approved steps** (the one way a workflow reads a bot's approved steps) and **RPA: Coding agent access**, and
updates them after an upgrade. The other workflows, **RPA: Approve by email** among them, are templates you import.
**RPA: Approve by email** is needed for approval by email, which self-repair and coding agents use. The node finds
these workflows by name, so keep the names ([Templates](reference/templates.md)).

**The chat model** is the n8n model node you connect to Run Steps. Only AI repair and a browser first run with empty
steps call it ([What the AI sees](#what-the-ai-sees)). The repaired steps go to a person as the next version. The
model node sends each request to the model you chose in it, which is outside n8n unless you host the model yourself
([Which model, and where the data goes](reference/ai-data.md#which-model-and-where-the-data-goes)).

**The browser service** runs Chromium behind a gate that checks a token. n8n opens a WebSocket to it with the address
and token of the **RPA Browser** credential ([Browser bots](#browser-bots)).

**RPA Queue** holds the work queues. n8n adds items and claims them with the RPA Queue credential. Every queue feeds
the browser service or one Windows pool, with a limit on runs at once. RPA Queue has no machine side, and RPA
Control never connects to it. Only when pool following is set, RPA Queue asks RPA Control with a read-only client key
how many machines of each pool its queues feed are online and free, and hands out an item of a pool only while one of
them can take it. It is built from the same code as RPA Control, as a second image, with its own database,
certificate, keys and settings (`RPA_QUEUE_*`). Its two listeners are those of RPA Control below, without the
machines ([RPA Queue and RPA Control](../images/control/README.md)).

**RPA Control** connects the Windows machines: enrollment, pools and the runs n8n opens on them. It has no work
queues: its service listener answers their paths as paths that do not exist. It has two listeners:

```mermaid
graph LR
  W["n8n: RPA node and RPA Queue Trigger"]
  ADM["An admin: control commands, console"]
  subgraph RC["RPA Control, one or two replicas"]
    SVC["Service listener: the one https address"]
    ADMIN["Admin listener: 127.0.0.1:8081 by default"]
  end
  M["Windows Server machines"]
  PG[("PostgreSQL")]
  SIEM["Your SIEM"]
  IDP["Identity provider, OIDC"]
  W -- "client key: desktop runs" --> SVC
  ADM -- "admin key, or a console sign-in" --> ADMIN
  SVC ~~~ M
  M -- "dial out on 443, machine key" --> SVC
  ADMIN -- "console sign-in" --> IDP
  RC --> PG
  RC -- "signed audit events" --> SIEM
  SIEM ~~~ PAD[" "] ~~~ PAD2[" "]
  style PAD fill:none,stroke:none
  style PAD2 fill:none,stroke:none
```

The service listener is the one
`https://` address that the machines and n8n both use (port 443 unless you name another). The admin listener
(`127.0.0.1:8081` by default) serves the admin API, the console and the metrics, and is never on the address the
machines dial. RPA Control keeps its state in a PostgreSQL database of its own, sends its audit events to your SIEM,
and signs people in to the console through your identity provider (OpenID Connect). The console comes with the Helm
chart and the `k8s-browser` module, or the image behind a proxy of your own; the compose stack and the Amazon ECS
module do not offer it ([The RPA Control console](install/rpa-control-console.md)).

**The Windows Server pool.** Each machine runs the desktop runner, which drives apps through UI Automation, and the
**RPA Supervisor**, a Windows service. The Supervisor keeps one outbound connection to RPA Control, with a key made
on the machine, signs the bot user in for each run and opens no inbound port
([Windows desktop bots through RPA Control](#windows-desktop-bots-through-rpa-control)).

**One Windows machine on the direct connection.** n8n connects to the runner on TCP 8765 itself. This is the way for a
first look on one machine on n8n's network ([The direct connection](#the-direct-connection)).

**A coding agent**, when you use one, reaches n8n only through the n8n MCP server and the workflow
**RPA: Coding agent access**: it tries steps with every write blocked and sends them to a person for approval
([AGENTS.md](../AGENTS.md)).

### Who holds which key

| Key | Where it is kept | What it allows |
|---|---|---|
| Browser token | The **RPA Browser** credential, and the gate's setting (`BROWSER_GATE_TOKEN_FILE` or `BROWSER_GATE_TOKEN`) | Open browser sessions |
| Signing key (Ed25519 private key) | The **RPA Step Signing** credential, in the project that holds the approvals | Approve steps |
| Public keys | The **RPA Step Verification** credential, on every workflow that runs bots | Check an approval, never make one |
| Client key (`rpa_ck_…`) | The **RPA Control** credential | Runs on its pools, sent only to the address it is bound to |
| Queue client key (`rpa_ck_…`, from `queue-key`) | The **RPA Queue** credential, on the work queue nodes and the RPA Queue Trigger of new workflows | Items of its queues, sent only to the address it is bound to |
| Read-only client key (`rpa_ck_…`, from `control key create --read-only`) | A file RPA Queue reads (`RPA_QUEUE_CONTROL_KEY_FILE`), only with pool following, or a scaling tool of yours | Read the machines and the capacity of the pools it names, nothing else |
| Audit key | A file the instance policy names (`audit.clientKeyFile`) | Post the node's audit events to RPA Queue or RPA Control, nothing else |
| Enrollment token | A file the installer reads once | Enroll machines into one pool, as many as its uses (1 by default, 500 at most) |
| Machine key (ECDSA P-256) | The Windows machine key store, not exportable | Prove the machine to RPA Control |
| Admin key | A file on each service's host (`RPA_QUEUE_ADMIN_KEY_FILE`, `RPA_CONTROL_ADMIN_KEY_FILE`), with an expiry | The admin commands of that service, never from the command line |
| Runner token | The **Connection Line** in the **RPA Desktop Runner** credential | The direct connection to one runner |

The full list, with what each key protects against: [Security](reference/security.md) and the
[threat model](reference/threat-model.md).

## Browser bots

The RPA node does not ship a browser. Its **RPA Browser** credential points at a browser service: here the
`rpa-browser` image, a gate that checks a token and serves up to four sessions at a time (`BROWSER_GATE_MAX_SESSIONS`,
1 to 64), in front of Playwright's server and Chromium.

```mermaid
graph TD
  subgraph N8N["n8n"]
    STEPS[("playwright_steps and playwright_runs")]
    RS["Run Steps"]
    VER["Signature check: RPA Step Verification"]
    ENG["RPA engine: policy, masking, traces"]
    MODEL["Chat model node"]
  end
  subgraph BRC["rpa-browser container"]
    GATE["Gate on 3000: token check, up to 4 sessions"]
    PWS["Playwright's server, loopback 3001"]
    CHR["Chromium"]
  end
  SITE["The sites the Site Login lists"]
  STEPS -- "approved steps, through RPA: Approved steps" --> RS
  RS --> VER
  VER -- "signature fits" --> ENG
  ENG -- "ws on the compose network, or wss with a certificate fingerprint" --> GATE
  GATE --> PWS --> CHR
  CHR -- "private addresses only if allowed" --> SITE
  ENG -- "page changed" --> MODEL
```

- Run Steps checks the steps' signature before it opens a page, and the engine lets the browser reach only the sites
  the **RPA Site Login** lists.
- When every session of the gate is in use, a run waits up to **Options → Wait for a Free Browser Session** (300 s by
  default, at most 600), and its **Max Seconds** start once it has a session. Still none free, the item fails `busy`
  (`no_free_session`) and nothing ran.
- A sign-in that needs a one-time code gets it from **RPA: One-time sign-in code** (from an email, an authenticator
  app on Windows, or a person).
- Passwords, codes and secret variables are masked in every output, log and trace.
- When a page changed, the connected chat model finds the new way. The engine proves the repaired steps in a fresh
  browser, with no model and no writes, and they wait for a person's approval as the next version.

Where the browser runs, its token gate and TLS: [n8n operator reference](reference/operator.md#where-the-browser-runs).

## Windows desktop bots through RPA Control

Nothing connects in to a Windows machine. Its RPA Supervisor dials out to RPA Control, and n8n's workers connect to
the same address. RPA's own programs listen for nothing from the network, Windows' Remote Desktop service is on because
the sign-in uses it from the machine to itself, and the machine's firewall decides whether port 3389 can be reached
from the network: the installer opens no rule for it. RPA Control picks a free machine of the pool and passes the run's data between the two, unchanged:
inside, n8n speaks the runner's own protocol, as it does on the direct connection.

```mermaid
sequenceDiagram
  participant W as n8n worker, Run Steps
  participant C as RPA Control
  participant S as RPA Supervisor
  participant R as Runner
  S->>C: machine leg /v1/machine, signed with the machine key
  W->>C: worker leg /v1/connect, client key, pool erp
  Note over W,C: waits for a free machine, 300 s by default
  C->>S: open, with a channel id
  S->>C: data channel /v1/data/id, signed again
  C->>W: ready, with the machine's name
  S->>R: sign the bot user in over Remote Desktop, then reach the runner
  W->>R: steps, passed on by RPA Control and the Supervisor
  R->>W: results and files
  Note over W,R: a dropped channel resumes within the run's lease, 60 s by default
  S->>R: sign the bot user out after the idle time, 15 s by default
```

- **Enrollment.** An admin makes an enrollment token for one pool (`control token --pool <pool>`): 1 to 500 uses and
  1 to 168 hours, 24 by default. The installer (`Get-Rpa.ps1 -ControlUrl … -EnrollmentTokenFile …`, or the MSI)
  enrolls the machine once, and from then on the machine proves itself with its own key. A machine name is taken once.
- **Approval of new machines.** With `RPA_CONTROL_APPROVE_NEW_MACHINES=1`, a new machine waits as `pending` until an
  admin approves it (`control approve <name>`). `control revoke <name>` refuses a machine for good.
- **Pools.** n8n asks for a pool (**Machine or Pool** → **A Pool**) or for one machine by name. With no free machine
  within **Wait for a Free Machine (Seconds)**, the item fails `busy` (`no_free_machine`). A run lasts at most 10
  minutes, the wait included.
- **Client keys.** `control key create --pools <a,b>` makes the key for n8n, shown once and bound to RPA Control's
  address; it reaches only the pools it names. A key for work queues is made in RPA Queue.
- **A dropped connection.** A run resumes its data channel within its lease, and no step runs twice. Otherwise a drop
  after the steps were sent ends the item with an unknown outcome.
- **Two replicas** share the database: one leads, the other stands by and takes over
  ([Two replicas](../images/control/README.md#two-replicas)).
- On the machine, the runner works as on the direct connection: its local policy limits which apps it may start and
  which controls count as writes. A machine that dials out has no browser (`-WithBrowser` is for the direct connection).
- The Windows package is not code-signed (no Authenticode signature). Each file of the release has a build
  attestation and a SHA-256: check `Get-Rpa.ps1` with `gh attestation verify` before it runs.

Install: [Desktop bots through RPA Control](install/rpa-control.md); the machine's side:
[Windows guide](install/windows.md); the wire format: [RPA Control protocol](reference/rpa-control-protocol.md).

## Steps, approval and self-healing

A bot is a list of steps. Nothing an import, a try or an AI repair makes runs as an approved version until a person
approves it and Sign Steps signs it.

```mermaid
flowchart TD
  A["Import form: a person reviews every step"] -- "Approve and sign" --> C["Sign Steps: private key in RPA Step Signing"]
  C --> D[("playwright_steps")]
  D -- "RPA: Approved steps" --> F["Run Steps: checks with the public keys in RPA Step Verification"]
  F -- "page or window changed" --> G["AI repair and a proof run"]
  G --> H["RPA: Approve by email"]
  H -- "approved: the next version" --> C
```

- **The key pair.** **RPA Step Signing** holds the private key and stays in the project that holds the approvals.
  Run Steps checks an approval with the public keys in **RPA Step Verification** and n8n's instance id, so the
  workflows that run bots hold no key that can approve. An approval names the steps, their version, the approver,
  when it ends, and the approver's choice of **AI Repair** and **Pictures**. Run Steps refuses a signature that is not
  a key-pair approval ([Security](reference/security.md#signing-and-approval)).
- **Before approval**, browser steps are tried only with every write blocked. Desktop steps are not replayed by an
  import; a desktop repair acts only in the runner's repair and probe modes, and never changes a declared write step
  ([Desktop runs](reference/security.md#desktop-runs)).
- **A repair** is proved before a person sees it: in a fresh browser with no model and no writes, or, on the desktop,
  up to the first step that writes, whose control is found and not used. The person approves the next version by
  email.

Every step and its fields: [Steps](reference/steps.md); the shipped workflows: [Templates](reference/templates.md).

## Work queues

A work queue is a named list of items in RPA Queue, each with a payload. The RPA Queue Trigger (or **Get Next Queue
Item**) claims items under a lock, and the workflow completes each one with **Complete Queue Item**.

```mermaid
stateDiagram-v2
  [*] --> new: Add Queue Items
  [*] --> deferred: added with a later time
  deferred --> new: its time comes
  new --> in_progress: claimed, one more attempt
  in_progress --> deferred: Defer Queue Item, attempt given back
  in_progress --> review: Defer Queue Item, deferred too often, attempt given back
  in_progress --> done: Done
  in_progress --> failed: Business Failure, or System Failure with no attempt left
  in_progress --> new: System Failure, attempts left, nothing written
  in_progress --> review: System Failure after a write, or the lock ran out
  review --> new: resolved by an admin
  review --> done: resolved by an admin
  review --> failed: resolved by an admin
  new --> failed: cancelled by an admin
  deferred --> failed: cancelled by an admin
  done --> [*]: deleted after 30 days
  failed --> [*]: deleted after 30 days
```

- **The lock.** A claim asks for a lock of 30 to 3,600 s (**Lock Time (Seconds)**, 900 by default), and
  **Extend Queue Item Lock** lengthens it. An item whose lock runs out with no result goes to `review`, never back to
  `new`: a write may have gone out.
- **Attempts.** An item is tried at most 3 times. Only a System Failure with nothing written goes back to `new`; with
  **A Write May Have Gone Out** on (the default unless Run Steps says nothing was written) it goes to `review`.
- **Review.** A person decides each item in review: on the **Queues** page of the service's console, or with
  `control item resolve <id> --to new|done|failed`. `new` runs the item again, so a write may be made twice. A
  complete that arrives with the item's lock token after its lock ran out still counts, as from `in_progress`.
- Done and failed items are deleted after 30 days; items in review stay until someone resolves them. Never put a
  secret in a payload.

Which to use, a loop, One Session for All Items or a queue: [Many items and long work](guides/long-work.md). The
operations: [Work queues](reference/operations.md#work-queues); the statuses on the wire:
[RPA Control protocol](reference/rpa-control-protocol.md#statuses).

## Policy and audit

**The instance policy** is a file for the whole n8n (`RPA_POLICY_FILE`, or `RPA_POLICY`, on every n8n process) that
workflow editors cannot change and that only makes the node stricter: which signing keys it trusts
(`signing.trustedKeys`), whether nothing unapproved may write (`signing.required`), which browser services, RPA Queue
and RPA Control addresses it may use (`services.browser`, `services.queue`, `services.control`), no direct desktop runners
(`desktop.direct: false`), no failure evidence (`desktop.evidence: "off"`), the AI (`ai`) and the audit (`audit`). The
browser service (`BROWSER_GATE_REQUIRE_POLICY=1`) and RPA Control (`RPA_CONTROL_REQUIRE_POLICY=1`) can refuse a caller
that sends no policy hash ([Instance policy](reference/instance-policy.md)).

**Audit events.** RPA Queue and RPA Control each write an event in the same transaction as each change: RPA Queue for
work queues, their items, keys and console sign-ins, RPA Control for enrollments, keys, tokens, runs and console
sign-ins. Each delivers its events to its audit address (`RPA_QUEUE_AUDIT_URL`, `RPA_CONTROL_AUDIT_URL`) as JSON lines
signed with an HMAC key (`X-RPA-Signature`), retried for up to 7 days. The RPA node sends its own events (approvals,
imports, runs, refusals by the policy) to the policy's `audit.url`, or, with an audit key in `audit.clientKeyFile`, to
RPA Queue or RPA Control at `POST /v1/audit`, which delivers them with its own. With `audit.required`, an approval
or a run does not happen unless its event was accepted ([Audit events](reference/audit-events.md)).

## The direct connection

For one machine on n8n's network, n8n can connect to the runner itself. The installer
(`Get-Rpa.ps1 -AllowFrom <n8n's IP address> -AutoSignIn`) opens TCP 8765 to n8n's address only, and `rpa connection`
prints the **Connection Line**: the runner's address, its token and its certificate's fingerprint. The setup command
(`setup --windows`) makes the **RPA Desktop Runner** credential from it, and n8n reaches the runner at
`wss://<machine>:8765/rpa/v1`.

```mermaid
graph LR
  NODE["n8n: Run Steps, RPA Desktop Runner credential"]
  subgraph WIN["One Windows machine, bot user signed in"]
    RUN["Runner on port 8765"]
  end
  NODE -- "wss, token, pinned certificate" --> RUN
  RUN ~~~ PAD[" "]
  style PAD fill:none,stroke:none
```

The bot user stays signed in: Windows' automatic sign-in (`-AutoSignIn`) or a person keeps its desktop open. The
runner (and the browser, when installed) listens itself and checks its token inside TLS. Running with nobody signed in
needs RPA Control: the RPA Supervisor then signs the bot user in for each run RPA Control sends, and listens on no
address. Unattended browser work runs in the browser service.

Use it for a trial on one machine, for Windows 10 and 11, for the browser on a Windows machine (`-WithBrowser`), and
for the workflow that reads a code from an authenticator app on Windows, which needs the direct connection for now. A
first look takes about a third of the commands RPA Control takes. From the second machine on, RPA Control costs less:
an enrollment token, which can serve many machines, nothing new in n8n, no inbound port on any machine, and a pool
that picks a free machine. `npx n8n-nodes-rpa machines migrate` moves
the Run Steps nodes to RPA Control ([Moving from a direct runner](reference/operations.md#moving-from-a-direct-runner)).

## What the AI sees

Only AI repair (in Run Steps and in Import Steps' test run) and a browser first run with empty steps call a model,
through the model node you connect. A secret the run knows is masked before anything is sent. A desktop repair sends a
screenshot only when **Show the Model Screenshots** is on and the approval allows **Pictures**, with black boxes over
password fields, typed values and secrets. The instance policy's `ai` turns AI off (`"off"`), allows desktop repair
from the text view only (`"text"`), or allows it (`"on"`, the default); a run takes the strictest of the policy, the
node and the approval. Every call, what it holds and where it goes: [What the node sends to an AI model](reference/ai-data.md).
