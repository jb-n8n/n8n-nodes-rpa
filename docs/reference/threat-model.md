# Threat model

**For:** whoever reviews or runs n8n with the RPA node, the browser service, RPA Control and the Windows machines.
**What:** the parts, the boundaries between them, who acts at each, the main threats and the control that answers
each, and what is deliberately not defended.

It describes what the software does; it promises nothing beyond that. Where a page of this repository says more, this
page links it rather than repeat it. Report a gap as [`SECURITY.md`](../../SECURITY.md) describes.

**Contents:** [The parts](#the-parts) · [The actors](#the-actors) · [The boundaries](#the-boundaries) ·
[The main threats](#the-main-threats) · [Accepted risks](#accepted-risks) · [Out of scope](#out-of-scope) ·
[Earlier review](#earlier-review)

## The parts

| Part | What it is | What it holds |
|---|---|---|
| **n8n with the RPA node** | n8n runs the workflows; the RPA node checks approvals, the sites a run may open, what it may send, and masks secrets, in n8n's own process. The [instance policy](instance-policy.md), a file the n8n operator controls, tightens it. | The credentials, encrypted with n8n's encryption key; the Data Tables `playwright_steps` and `playwright_runs`; the workflows and their executions, among them **RPA: Operations** when it is set up, which deletes old run rows and rejected or superseded step rows (after 90 days by default) and mails alerts ([Backup and restore](backup-and-restore.md#n8n)) |
| **The browser service** | A browser in a container of its own that n8n reaches over Playwright's Browser Server protocol, or a browser vendor's CDP endpoint (the **RPA Browser** credential). Development only: a local browser beside n8n. | The pages of the runs it serves |
| **RPA Queue** | The work queue service: a second image built from RPA Control's code, with no machine side and a database of its own. A service listener for n8n (the work queues, the review list and the RPA node's audit events, `POST /v1/audit`); an admin listener for the admin API, the console and the metrics. Postgres behind it. | The work queues and their items, each with its payload and result as sent; client keys and console sessions as hashes; the audit outbox, with the RPA node's events posted with an audit key (the same tables as [RPA Control's database](backup-and-restore.md#rpa-controls-database)) |
| **RPA Control** | A service between n8n and the Windows machines that dial out to it. A service listener for the machines, n8n's workers, enrollment and the RPA node's audit events (`POST /v1/audit`), and no work queues; an admin listener for the admin API, the console and the metrics. Postgres behind it. | Machines and their public keys; tokens, client keys and console sessions as hashes; the audit outbox, with the RPA node's events posted with an audit key ([its database](backup-and-restore.md#rpa-controls-database)) |
| **The Windows machine** | The **RPA Supervisor**, a Windows service that runs as LocalSystem, holds the machine key and, through its connector, the connection to RPA Control; the **runner**, which runs as the bot user and carries out the steps; the bot user's Windows session. | The machine key, `connection.json`, the runner's policy and token, the bot user's password ([Windows machines](backup-and-restore.md#windows-machines)) |
| **The identity provider** | OpenID Connect for the consoles of RPA Queue and RPA Control (Entra ID, Keycloak or another), and only for them. | Who may sign in to the console, and with which role |
| **The SIEM** | The HTTPS receiver of the audit events of RPA Queue, RPA Control and the RPA node ([Audit events](audit-events.md)). | The record of truth of what was approved, run and changed |
| **The chat model provider** | The model behind n8n's chat model sub-node that AI repair and the first build from a Goal use. | What a repair shows it: page or app content, and screenshots when they are on |

## The actors

| Actor | What they can do | What limits them |
|---|---|---|
| **Workflow editor** | Build and change workflows, use the credentials shared with them, run unsigned steps, edit Data Tables of their project | The settings that must be typed on the node ([Settings you must type](security.md#settings-you-must-type)); a step list runs as approved only with a valid approval, and unsigned steps are held to narrower limits ([Browser runs](security.md#browser-runs)); the instance policy and the runner's policy are out of their reach |
| **Approver** | Approve or reject a step list on the import form or through an approval email | The **Approver Allowlist** on Sign Steps; Sign Steps signs only the steps the review page showed ([Signing and approval](security.md#signing-and-approval)) |
| **n8n admin** | Everything n8n can: every credential, the RPA Step Signing key among them, and the instance policy file and the environment of n8n's processes | Nothing in the RPA node. Not defended against ([Out of scope](#out-of-scope)) |
| **RPA Queue admin** | With the admin key or the console's `admin` role: make work queues and client keys for them, set the limit on runs at once, and decide the items in review | Each key made, each limit set and each item decided is an audit event ([Events](audit-events.md#events)); every use of the admin key writes a `key.use` event before the action; the admin key always expires |
| **RPA Control admin** | With the admin key or the console's `admin` role: make enrollment tokens and client keys, approve, release and revoke machines (approving and releasing need only the console's `operator` role). It has no work queues | Each such change is an audit event in the same transaction ([Events](audit-events.md#events)); the admin key always expires |
| **A machine's local user** | Use the Windows machine | An ordinary user cannot read `connection.json` or the runner's token, or change the runner's policy. A local administrator can do all of it, and can use the machine key: not defended against |
| **The bot user** | The Windows account the runner, and the apps it starts, run as | The runner starts only the apps its policy lists and acts only in their windows ([Desktop runs](security.md#desktop-runs)). An allowed app can start other programs (through its file dialogs, for example), so whatever Windows lets the bot user do, a run can |
| **Someone on the network** | See and send traffic between the parts | TLS on every connection of a machine or of n8n to RPA Control or RPA Queue, except to `localhost` (the admin listener is plain HTTP on the loopback, its default, and HTTPS on any other address when the service has its certificate: [What crosses a network in clear](security.md#what-crosses-a-network-in-clear)); the runner's and the browser's tokens and certificate fingerprints; `-AllowFrom` on a direct runner |
| **Someone who can read a database** | Read n8n's, RPA Queue's or RPA Control's database, or a backup of one | n8n's credentials are encrypted; RPA Queue and RPA Control keep client keys, sessions and enrollment tokens only as SHA-256 hashes, but the key each one's replicas share is there as it is ([Accepted risks](#accepted-risks)). The Data Tables, the run log, the work queue items and the audit outbox are readable as they are ([Who may read a backup](backup-and-restore.md#the-stores)) |

## The boundaries

### n8n and the people who use it

- **Crosses:** workflows and node settings from editors; approvals from approvers.
- **Authenticated by:** n8n's own sign-in and sharing. The import form uses n8n's sign-in or, as an option, Basic Auth;
  an approval email carries a bearer link ([Approval](security.md#signing-and-approval)).
- **Checked:** Sign Steps signs only for an approver on its **Approver Allowlist**, and only the steps the review page
  showed. A key-pair approval names the n8n instance, the bot, its version and the RPA Site Login it is for (desktop
  steps: the app); Run Steps
  refuses with `script_untrusted` an approval for another instance (reason `bind_mismatch`), an edited row, a key the instance
  policy does not trust, a version below the one **Revoked Versions** names, and a signature that is not a key-pair
  approval.
- **Not defended:** an agent connected through n8n's MCP as the owner, and Data
  Table write access ([Accepted risks](security.md#accepted-risks)). The approval link is a bearer link.

### n8n and the browser service

- **Crosses:** the steps of a run, as browser commands; the pages and their requests.
- **Authenticated by:** the RPA Browser credential's token and, where given, the certificate fingerprint of the
  endpoint. The gate admits a connection only with the token, and the chart's NetworkPolicy admits only n8n's pods to
  the gate's port. With a certificate (`tls.existingSecret` in the chart, the TLS secrets on ECS), n8n connects over
  `wss://` and the token crosses the cluster or VPC encrypted. Without one, the address is `ws://`, and the token, the
  passwords a sign-in types and the pages cross that network in clear.
- **Checked:** in n8n's process, every request against the sites and writes the run may use, and every redirect hop
  against addresses on your own network ([Browser runs](security.md#browser-runs)).
- **Not defended:** what a page does on a GET, DNS lookups by a remote browser, and a page that takes over its
  browser, which then reaches the other sessions of its pod ([Accepted risks](security.md#accepted-risks)).

### n8n and RPA Control

- **Crosses:** desktop runs, from n8n's worker to a machine and back; the machine list; with an audit key, the RPA
  node's audit events (`POST /v1/audit`). Between n8n and RPA Queue, the work queue items (added, claimed, completed,
  extended, deferred), the review list and the audit events cross the same way, with the RPA Queue credential's client
  key, and are checked the same way. RPA Control has no work queues: it answers their paths as paths that do not
  exist, before it reads the request or looks a key up. When RPA Queue follows the machines of the pools its queues
  feed, it reads their capacity from RPA Control (`GET /v1/pools`) over HTTPS only, with a read-only client key, and
  refuses an answer for any other kind of key.
- **Authenticated by:** a client key (`rpa_ck_…`), over HTTPS and WSS (plain HTTP only to `localhost`). The credential sends the key only to the
  address it is bound to ([TLS and the one address](../../images/control/README.md#tls-and-the-one-address)), and
  trusts RPA Control's certificate through public CAs or its **CA Certificate**.
- **Checked:** the key's pools and queues: a key reaches no machine of another pool and no queue it does not name, and
  an item of a queue it does not name is answered as an unknown item is. An audit key reaches no pool or queue and only
  posts audit events; a key for pools or queues is refused on `/v1/audit`. Every data channel gets two `bot.run`
  records that RPA Control writes itself. A queue item whose lock runs out goes to review, never back to `new`
  ([Work queues](rpa-control-protocol.md#work-queues)).
- **Not defended:** the run metadata a worker declares is recorded as sent, not verified
  ([Events](audit-events.md#events)). A queue item's payload is what the workflow that added it sent: the service checks
  its size, not what it says.

### RPA Control and a machine

- **Crosses:** runs, from RPA Control to the RPA Supervisor, which carries each to the runner on `127.0.0.1`.
- **Authenticated by:** the machine signs a challenge of each connection with its machine key, for one of RPA Control's
  public host names. RPA Control's answers are authenticated by TLS only ([Errors](rpa-control-protocol.md#errors)).
- **Checked:** the machine's status (`active`); a second connection for a connected machine that still answers is
  refused and recorded (`machine.duplicate`).
- **Not defended:** anything that can answer inside a TLS connection the machine trusts can send it any answer; none
  of them stops a machine for good ([Errors](rpa-control-protocol.md#errors)).

### Enrollment

- **Crosses:** a new machine's name and public key.
- **Authenticated by:** an enrollment token (`rpa_et_…`) for one pool, stored as its SHA-256, with 1 to 500 uses and
  an expiry of 168 hours at most; a proof signed with the new key for one of RPA Control's public host names.
- **Checked:** a name taken by another key is refused; a revoked key is never accepted again; every enrollment is an
  audit event `machine.enroll` with `alert: true`. With `RPA_CONTROL_APPROVE_NEW_MACHINES=1` a new machine waits as
  `pending` until an admin approves it ([Enrollment](../../images/control/README.md#enrollment)).

### Admins and RPA Control

- **Crosses:** admin requests and console pages, on the admin listener only.
- **Authenticated by:** the admin key (`rpa_ak_…`, off unless set, always with an expiry), or a console session after
  single sign-on. `/metrics` answers only to a metrics token (`rpa_mt_…`) from the file the operator gives, and refuses
  every call without that file. `/healthz`, on both listeners, answers only to the health token the service makes at
  each start and writes to a file only its own user can read. The console's sign-in start (`/console/login`) and its
  callback (`/console/callback`) are the only two routes without a credential: the state, nonce and PKCE verifier of
  the sign-in, bound to the sign-in cookie, and a limit per address protect them
  ([Console](../install/rpa-control-console.md)).
- **Checked:** the console's role (`viewer`, `operator`, `admin`), a CSRF token on every change; every use of the admin
  key is an audit event `key.use`, and refused requests are counted ([Admin API](../../images/control/README.md#admin-api)).
- **Between two replicas:** the replica that does not lead passes admin requests to the leader, encrypted and
  authenticated under a key the replicas share through the database; the leader refuses an envelope it saw before, one
  for another term, or one more than 30 s off its clock ([Two replicas](../../images/control/README.md#two-replicas)).
- **Not defended:** whoever can write RPA Control's database ([Two replicas](../../images/control/README.md#two-replicas)).
  Whoever can read it, or a backup of it, holds the key the replicas share, so with a view of the traffic between the
  replicas they can read the admin requests passed on ([Accepted risks](#accepted-risks)).
- **Kubernetes:** the right to run commands in the pods of RPA Control or RPA Queue (`pods/exec` in their namespace) is
  the right to administer them, as the admin commands run there, so grant it only to RPA administrators.

### The identity provider and the console

- **Crosses:** the ID token of a user who signs in.
- **Authenticated by:** the authorization code flow with PKCE; RPA Control checks the ID token's signature, issuer,
  audience, expiry and nonce ([How sign-in is protected](../install/rpa-control-console.md#how-sign-in-is-protected)).
- **Not defended:** a role taken away at the identity provider holds until the session ends, at most 8 hours
  ([What the roles may do](../install/rpa-control-console.md#what-the-roles-may-do)).

### RPA Control, the RPA node and the SIEM

- **Crosses:** audit events, as JSON lines over HTTPS: RPA Control's own, and the RPA node's, which the node sends to
  the receiver itself (`audit.hmacKeyFile`) or posts to RPA Control (`audit.clientKeyFile`, `POST /v1/audit`), which
  stores them in its outbox and delivers them with its own
  ([Through RPA Control](audit-events.md#through-rpa-control)). RPA Queue sends its own events, and takes the node's,
  the same way.
- **Authenticated by:** `X-RPA-Signature`, an HMAC-SHA256 of the body with a key the sender and the receiver share; the
  receiver's certificate ([Checking the signature](audit-events.md#checking-the-signature)). Into RPA Control, the
  node's audit key: RPA Control stores a key's events under a source of that key's own and names the key in each, so
  one key cannot take another's numbers.
- **Checked:** no event holds a secret; RPA Control replaces anything of the shape of its own secrets with
  `[redacted]`; the outbox's trigger refuses to change an event, to delete one that is not marked delivered or is
  less than a day old, and to set or clear a delivery mark at any time but the moment of the change. RPA Control
  takes no more events from an audit key while 100,000 of them wait for delivery (`429`).
- **Not defended:** the database's owner role or a superuser can remove that trigger; the trigger does not check that
  an event marked delivered reached the receiver, so the runtime role can mark one that did not, and the receiver
  sees a gap in `seq`, which it should alert on ([Delivery](audit-events.md#delivery)); the RPA node's events wait only in the memory of the n8n process until the
  receiver, or RPA Control, has taken them ([Events of the RPA node](audit-events.md#events-of-the-rpa-node)); an event
  posted with an audit key is stored as the node sent it, apart from the source and client key RPA Control sets and its
  redaction; RPA Control does not check what it says.

### n8n and the chat model provider

- **Crosses:** what AI repair shows the model (page text, an app's UI Automation view, screenshots when **Show the
  Model Screenshots** is on); the steps the model proposes.
- **Checked:** secrets are masked in text and painted over in screenshots before they leave
  ([Desktop runs](security.md#desktop-runs)). What the model proposes is not approved: before approval a browser repair
  runs with every write blocked, and a desktop repair only in the runner's repair and probe modes.
- **Not defended:** secrets drawn inside images or canvas; ordinary page and app data reaches the provider
  ([Accepted risks](security.md#accepted-risks), [Desktop runs](security.md#desktop-runs)).

### Inside the Windows machine

- **Crosses:** each run, from the RPA Supervisor (LocalSystem) to the runner (the bot user) on `127.0.0.1`.
- **Authenticated by:** the runner's token, which only SYSTEM, administrators and the bot user can read.
- **Checked:** the runner's policy, which only administrators can change: the allowed apps, the write controls, the
  gated keys ([Desktop runs](security.md#desktop-runs)). With nobody signed in, the sign-in checks who answers: the
  supervisor's Remote Desktop connection to `127.0.0.2:3389` does not check the server's identity, but it starts only
  after every listener on that port is found to be the Remote Desktop service, and while that service listens Windows
  refuses any other process a listener there (seen on Windows Server 2022 and 2025; the windows job tests it). The
  supervisor listens on no address, and signs the bot user in only for a run RPA Control opens and for the installer's
  first sign-in, which is asked for through named events that SYSTEM owns, that only SYSTEM and Administrators may
  open, and that the service and the installer use only with exactly that owner and access list.
- **Not defended:** a local administrator.
- **A user signed in on the machine can stop unattended sign-ins.** A standard user can open a listener of their own on
  port 3389 of the IPv6 wildcard address (seen on Windows Server 2022 and 2025). It receives none of the sign-in's
  connections, so it does not get the bot user's password, but the check before each unattended sign-in finds a
  listener that is not the Remote Desktop service and refuses the sign-in, each time, while that listener is there.
  The refusal in the supervisor's log names it by its process id ("Another program (process …) listens on the Remote
  Desktop port 3389").
  Keep bot machines for bots: no interactive standard users on them.

### n8n and a runner installed directly

- **Crosses:** desktop runs, from n8n straight to the runner's port.
- **Authenticated by:** the **RPA Desktop Runner** credential's token and certificate fingerprint; the firewall rule's
  `-AllowFrom` addresses.
- **Checked:** the runner's policy as above. `desktop.direct: false` in the instance policy turns direct runners off,
  so every desktop run goes through RPA Control and its `bot.run` records ([The keys](instance-policy.md#the-keys)).

## The main threats

| Threat | The control that answers it | Where it is tested or documented |
|---|---|---|
| **A bot changed after approval** | The approval signs the steps, their name, version and start site, the Site Login and the n8n instance; Run Steps checks it before any step runs (`script_untrusted`, with a reason such as `bind_mismatch`), checks **Expected Version** when set, and refuses versions below **Revoked Versions** | [Signing and approval](security.md#signing-and-approval); `packages/engine/test/sign3.test.ts`, `packages/n8n-nodes-rpa/test/run-steps.test.ts` |
| **A stolen client key** | Revoke the key or one of its values: refused at once, its connections and its waiting work queue claims ended (`401`), also when a value expires; an audit post that reaches the store after the revoke is `401` and stores nothing; the key reaches only its pools and queues, and an audit key only `POST /v1/audit`; it is sent only to the address it is bound to; every run names the key and value in `bot.run` | [Admin API](../../images/control/README.md#admin-api); `images/control/test/admin.test.js`, `images/control/test/queues.test.js`, `images/control/test/audit-intake.test.js`, `packages/n8n-nodes-rpa/test/desktop.test.ts` |
| **A work queue item run twice** | A lock that runs out puts the item in review, never back to `new`, and so does a **System Failure** sent with **A Write May Have Gone Out** on; an item in review leaves it only by a person's decision (`control item resolve`, or the console's **Queues** page with the `admin` role), recorded as `queue.item.resolve`, or by a late complete from the bot that held it. `queue.item.review` is an alert, and **RPA: Operations** mails each item in review. A **System Failure** without that switch runs the item again while it has attempts left: the workflow that completes the item decides it | [Work queues](operations.md#work-queues); `images/control/test/queues.test.js`, `packages/n8n-nodes-rpa/test/queues.test.ts` |
| **A stolen enrollment token** | Stored as a hash, for one pool; one use and 24 hours unless it was made wider (500 uses and 168 hours at most); `control token revoke` ends it; every enrollment is an alert `machine.enroll`. With approval of new machines off (the default), the machine is `active` at once and is given its pool's runs, with the values those runs send it; `RPA_CONTROL_APPROVE_NEW_MACHINES=1` holds it as `pending` until an admin approves it, as the fleet guide sets up ([Enrollment tokens](../install/windows-fleet.md#4-enrollment-tokens)) | [Enrollment](../../images/control/README.md#enrollment); `images/control/test/enroll.test.js` |
| **A hostile machine** | It reaches only its pool's runs; `control revoke` refuses it and its key for good; a clone of an enrolled machine is refused while the original answers (`machine.duplicate`); its claims about a run are its own, and an approval is decided in n8n, not on the machine | [Desktop runs](security.md#desktop-runs), [Errors](rpa-control-protocol.md#errors); `images/control/test/machine-leg.test.js` |
| **A hostile page or desktop app steering AI repair** | Nothing a repair makes runs as approved before a person approves it; until then every browser write is blocked and a desktop repair runs only in the runner's repair and probe modes; during a repair and its proof, an address that names a destructive action ends the run | [Approval](security.md#signing-and-approval), [Desktop runs](security.md#desktop-runs); `packages/engine/test/run-writes.browser.test.ts`, `packages/engine/test/prove.browser.test.ts`, `packages/engine/test/desktop-repair-marks.test.ts` |
| **A secret reaching a log, an audit event or the model** | The engine masks every secret of a run in outputs, errors, logs and traces; screenshots paint over masked values; RPA Control's logs and events redact the shapes of its own secrets; no audit event holds a secret | [Browser runs](security.md#browser-runs), [Desktop runs](security.md#desktop-runs), [Event format](audit-events.md#event-format); `packages/engine/test/secrets.test.ts`, `packages/engine/test/desktop-repair-pictures.test.ts`, `images/control/test/log.test.js`, `images/control/test/secret-scan.test.js` |
| **A replica impersonating the leader** | The lease row and its `epoch`, checked in the same transaction as every leader's write; requests passed between replicas are encrypted and authenticated, and refused when seen before, for another term or off in time; a takeover is the event `control.failover` | [Two replicas](../../images/control/README.md#two-replicas); `images/control/test/leader.test.js`, `images/control/test/admin-forward.test.js` |
| **Traffic recorded today, decrypted later with a quantum computer** | TLS 1.3 with a hybrid ML-KEM key exchange wherever both ends have it: RPA Control and n8n on Node.js 22.20 or later offer `X25519MLKEM768` first; `RPA_CONTROL_TLS_POST_QUANTUM=require` (the Helm chart's `control.tls.postQuantum: require`) makes RPA Control's service listener refuse every connection without one; the RPA Control credential test names the key exchange. Signatures (approvals, machine identity, certificates) are not post-quantum | [Post-quantum cryptography](security.md#post-quantum-cryptography); `images/control/test/tls.test.js`, `packages/n8n-nodes-rpa/test/credentials.test.ts`, `deploy/helm/rpa-browser/tests/assert.mjs`, `deploy/test/kind-e2e.sh` |
| **An editor avoiding the audit trail** | The node's audit settings live only in the instance policy: no parameter, credential, expression, **Continue On Fail** or error branch turns an event off; `audit.required` makes an approval or a run wait for the receiver; RPA Control writes `bot.run` for every data channel whatever the node is set to. Changes an editor makes in n8n itself (a workflow, a credential, a Data Table row) are not events of the RPA node; what they lead to is recorded. **Require Signed Steps** is a setting of the node, so whoever may edit the workflow can turn it off; no event records the setting. A run's `bot.run` names a `keyFingerprint` only when a key-pair approval verified, so a run whose events name none did not run on one: it ran unsigned, or was refused | [Events of the RPA node](audit-events.md#events-of-the-rpa-node), [Audit events](instance-policy.md#audit-events); `packages/n8n-nodes-rpa/test/audit.test.ts`, `images/control/test/audit.test.js` |

## Accepted risks

The risks the project accepts are written where they apply. This page does not restate them. The findings of an
earlier review and the risks it left are in [Earlier review](#earlier-review).

- [Accepted risks](security.md#accepted-risks) in the security reference: an agent connected as the owner can sign; the test-run and MCP refusals are tripwires, not walls; GET side effects; DNS
  lookups; Data Table write access; a page that takes over its browser; secrets drawn inside images or canvas; evidence, change lists and step intents as the run reported
  them; retries; a compromised RPA Control; a proxy that inspects TLS where no CA is pinned; a run that waits holding
  a worker slot; the break-glass admin key; an audit receiver down for more than seven days.
- [Desktop runs](security.md#desktop-runs): ordinary app data reaches the chat model's provider; text drawn without UI
  Automation cannot be checked; an unlisted command may be clicked twice before approval in probe mode (in the repair
  and again in its proof).
- [Who can reach the ports](../install/windows.md#who-can-reach-the-ports): the browser's token on a Windows machine
  acts as the bot user.
- [Errors](rpa-control-protocol.md#errors): RPA Control's answers to machines are authenticated by TLS only.
- [Two replicas](../../images/control/README.md#two-replicas): whoever can write RPA Control's database.
- **A reader of RPA Control's database between two replicas.** Someone who can read RPA Control's database or a backup
  of it, and see the traffic between the two replicas, can read the admin requests one replica passes on to the other:
  the admin key, a console cookie, a key or token made in that request. Let only RPA Control's own roles read the database,
  encrypt its backups, and let only the replicas reach each other's admin port (the chart's NetworkPolicy does that).
- [Delivery](audit-events.md#delivery): the database's owner role or a superuser can remove the outbox's guard.
- [Run metadata is declared, not verified](audit-events.md#events).
- [Events of the RPA node](audit-events.md#events-of-the-rpa-node), under "What sends no event": changes a workflow
  editor makes in n8n itself are not events of the RPA node.
- [RPA: Operations](templates.md#rpa-operations): once its daily pass deletes a `rejected` or `superseded` row of
  `playwright_steps`, who decided that version is recorded only at the audit receiver, and only when the instance policy
  has `audit`.

## Out of scope

- **n8n itself:** its sign-in, sharing, roles, encryption of credentials and its own logs. Whoever administers n8n
  holds every credential, the signing key among them.
- **The hosts:** the operating systems, containers and Kubernetes clusters the parts run on, and Postgres and Redis.
  Whoever controls a host controls what runs on it.
- **The Windows machine's administrators** and Windows itself.
- **The identity provider, the SIEM and the chat model provider:** how they keep what they receive.
- **The sites and apps the bots use:** what they do with what a bot sends them.

## Earlier review

**October 2026, scope 0.1, superseded by the key-pair approvals in 0.3.** This is the security review of October 2026,
kept as a record. Its scope was the browser engine, the node and its credentials, the templates and the compose stack
with its browser image, as they were then. What came later is not in it: in 0.2.0 the desktop runner, the policy tool,
the Windows installer (automatic sign-in, firewall rules), the browser host and the certificate fingerprint check; in
0.3.0 RPA Control, the work queues and the key-pair approvals. The HMAC signing it names was replaced by the key-pair
approvals ([Signing and approval](security.md#signing-and-approval)). Where this record and the sections above differ,
the sections above describe the current version.

Three independent reviews, one per boundary: network egress, secrets and step integrity, and the AI agent plus
infrastructure and supply chain. Each finding was fixed test first: a new test failed on the old code and passes on the
fix. An automated review then re-checked every fix, and its findings were fixed the same way.

No reviewer found a way to run steps nobody approved. The signing chain of that version (canonical JSON, HMAC binding,
timing-safe compare, Expected Version, Sign Steps' rechecks) held.

### Findings and fixes

| ID | Severity | Finding | Fix |
|---|---|---|---|
| N-H1 | High | Shared workers, and WebSockets opened from any worker, never reached `context.route` or `routeWebSocket`: no allowlist, no private-address block, no write block, no log. Reproduced against a Playwright server. `WebSocketStream` and `WebTransport` bypassed the same way. | An init script in every frame (`browser/harden.ts`) removes `SharedWorker`, `WebSocketStream`, `WebTransport` and WebRTC, and starts each `Worker` through a `blob:` loader that deletes `WebSocket` in the worker before loading the original script. Page script cannot restore them. |
| N-M1 | Medium | WebRTC TURN over TCP reached any host and port. | Covered by the same init script. |
| A1 | Medium | Prompt injection could steer the AI repair agent into GET side effects: a link with `?action=cancel`, a GET form to `/admin/purge`, `formaction`. The denylist only saw names and the href path. | The click check runs the denylist on the full decoded address and on form targets, with a wider word list matched as whole words. In agent and proof sessions, a navigation to a destructive address ends the run. Lenient percent-decoding, login-page queries checked, over-long targets refused. |
| A2 | Medium | The review message compared step intent text only, so a step that kept its intent but targeted another element showed as unchanged, and new pop-up handlers were not shown. | Changes come from the canonical steps. Every candidate a locator may match is listed, names JSON-quoted, and new handlers are flagged. Sign Steps refuses an item whose change list or flags do not match its steps. |
| A3 | Medium | With a Site Login, any credential-listed form could be posted at any moment of a run, not only by a declared `submit` step. | A run may post a credential-listed form only when its steps declare it, each only while its own step runs and at most 3 times. POSTs to the sign-in pages and writes between sites under **Sites Allowed in Embedded Frames** are outside this rule ([Browser runs](security.md#browser-runs)). |
| C1 | Medium | Login Breaker Reset Key accepted expressions and was read per item, so `{{$json.id}}` reset the breaker on every item (5 items gave 5 login attempts). | The key is literal-only and read once per execution; a breaker tripped in an execution stays open for the rest of it. |
| C2 | Low to Medium | The masker missed form, path and double percent-encoding, partial HTML escaping (Chromium never escapes `'`), entity variants, `\x` escapes, full-width forms and unaligned base64. | All added; checks that refuse a secret decode first. |
| C3 | Low | The typed TOTP code was kept in traces. | The current and neighbouring codes are added to the run's masker before typing, matched as whole numbers even after an escaped non-digit. |
| H2 | Low | The approval email interpolated run values unescaped. | HTML-escaped like the review email. |
| B1 | Medium | The engine was a separate, unpublished package (dependency confusion if its name were taken on npm). | The engine is bundled inside `n8n-nodes-rpa`; the package's only runtime dependencies are `playwright-core`, `fflate` and `redis`, pinned, and releases are published from CI with npm provenance. |
| B2 | Medium (needs a renderer exploit) | The browser shared a network with Mailpit and n8n, so a compromised renderer could read approval links. | Compose networks are split: the browser and the sandbox are on `browser`, Mailpit on `mail`, n8n on both. Since 0.2.0 the sandbox and Mailpit also share `sample-mail`, for the sample site's code mails: the sample site can reach Mailpit, so it is a test-only part of the stack; the browser is on neither mail network. |
| Infra | Hardening | No capability limits, images pinned by tag, install scripts allowed, run-server stderr could expose its secret path, encryption key stored only in the volume, the run-server downloaded at start. | `cap_drop: ALL`, `no-new-privileges`, memory and process limits for the browser, images pinned by digest, `--ignore-scripts`, run-server output discarded, `N8N_ENCRYPTION_KEY` can be set from the operator's own secret store (required in queue mode, where n8n and its workers must share one key; otherwise n8n keeps the key it makes in its `n8n_data` volume, which is then protected like the key), unverified installs off, the run-server installed at build time from a lockfile with integrity hashes. |
| Repo | Hygiene | No CI, secret scan, Dependabot, CODEOWNERS or SECURITY.md; demo passwords hard-coded. | CI (build, typecheck, tests, offline acceptance, `pnpm audit --prod`, gitleaks) with actions pinned by SHA, Dependabot, CODEOWNERS, SECURITY.md; sandbox passwords are synthetic defaults, overridable by environment. |
| Agent | Low | Provider token counts were trusted; a negative count kept the token budget from running out. | Counts are clamped to finite non-negative integers. |

### Residual risk

- **Redirect hops in AI repair.** Fixed since this review: every redirect hop, in every session, is now checked before the browser sends it (`browser/redirects.ts`). The check intercepts each hop in the browser through a browser-level DevTools session instead of fetching it with `route.fetch`, so the browser keeps its pinned addresses and the DNS-rebinding check still applies.
- **GET side effects behind ordinary addresses** are not detected, and the accepted risk for signed steps is unchanged.
- **Network layer.** The engine's checks run on what Playwright exposes. The browser can still reach `n8n:5678` on the compose network, and a page can make the browser look up a host name in DNS. For production, put the browser behind an egress firewall or proxy that blocks private addresses and pins each connection to a checked address.
- **CSP and Trusted Types.** Sites that forbid `blob:` workers can no longer start dedicated workers (fails closed).
- **Masking.** Values typed by `fill` are not masked (documented). Line-wrapped base64 and secrets shorter than about 5 bytes inside longer base64 are not matched.
- **Sign Steps** has no base steps, so a crafted item can omit a step change from its change list. Flags and handlers cannot be hidden.
- **Single process.** The breaker and the lock hold within one n8n process. (Since then, an RPA Redis credential shares them between workers in queue mode.)
