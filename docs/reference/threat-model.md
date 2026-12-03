# Threat model

For whoever reviews or runs n8n with the RPA node, the browser service, RPA Control and the Windows machines: the
parts, the boundaries between them, who acts at each, the main threats and the control that answers each, and what is
deliberately not defended. It describes what the software does; it promises nothing beyond that. Where a page of this
repository says more, this page links it rather than repeat it. Report a gap as [`SECURITY.md`](../../SECURITY.md)
describes.

**Contents:** [The parts](#the-parts) · [The actors](#the-actors) · [The boundaries](#the-boundaries) ·
[The main threats](#the-main-threats) · [Accepted risks](#accepted-risks) · [Out of scope](#out-of-scope)

## The parts

| Part | What it is | What it holds |
|---|---|---|
| **n8n with the RPA node** | n8n runs the workflows; the RPA node checks approvals, the sites a run may open, what it may send, and masks secrets, in n8n's own process. The [instance policy](instance-policy.md), a file the n8n operator controls, tightens it. | The credentials, encrypted with `N8N_ENCRYPTION_KEY`; the Data Tables `playwright_steps` and `playwright_runs`; the workflows and their executions ([Backup and restore](backup-and-restore.md#n8n)) |
| **The browser service** | A browser in a container of its own that n8n reaches over Playwright's Browser Server protocol, or a browser vendor's CDP endpoint (the **RPA Browser** credential). Development only: a local browser beside n8n. | The pages of the runs it serves |
| **RPA Control** | A service between n8n and the Windows machines that dial out to it. A service listener for the machines, n8n's workers and enrollment; an admin listener for the admin API, the console and the metrics. Postgres behind it. | Machines and their public keys; tokens, client keys and console sessions as hashes; the audit outbox ([its database](backup-and-restore.md#rpa-controls-database)) |
| **The Windows machine** | The **RPA Supervisor**, a Windows service that runs as LocalSystem, holds the machine key and, through its connector, the connection to RPA Control; the **runner**, which runs as the bot user and carries out the steps; the bot user's Windows session. | The machine key, `connection.json`, the runner's policy and token, the bot user's password ([Windows machines](backup-and-restore.md#windows-machines)) |
| **The identity provider** | OpenID Connect for RPA Control's console (Entra ID, Keycloak or another), and only for it. | Who may sign in to the console, and with which role |
| **The SIEM** | The HTTPS receiver of the audit events of RPA Control and of the RPA node ([Audit events](audit-events.md)). | The record of truth of what was approved, run and changed |
| **The chat model provider** | The model behind n8n's chat model sub-node that AI repair and the first build from a Goal use. | What a repair shows it: page or app content, and screenshots when they are on |

## The actors

| Actor | What they can do | What limits them |
|---|---|---|
| **Workflow editor** | Build and change workflows, use the credentials shared with them, run unsigned steps, edit Data Tables of their project | The settings that must be typed on the node ([Settings you must type](security.md#settings-you-must-type)); a step list runs as approved only with a valid approval, and unsigned steps are held to narrower limits ([Browser runs](security.md#browser-runs)); the instance policy and the runner's policy are out of their reach |
| **Approver** | Approve or reject a step list on the import form or through an approval email | The **Approver Allowlist** on Sign Steps; Sign Steps signs only the steps the review page showed ([Signing and approval](security.md#signing-and-approval)) |
| **n8n admin** | Everything n8n can: every credential, the RPA Step Signing key among them, and the instance policy file and the environment of n8n's processes | Nothing in the RPA node. Not defended against ([Out of scope](#out-of-scope)) |
| **RPA Control admin** | With the admin key or the console's `admin` role: make enrollment tokens and client keys, approve, release and revoke machines | Each such change is an audit event in the same transaction ([Events](audit-events.md#events)); the admin key always expires |
| **A machine's local user** | Use the Windows machine | An ordinary user cannot read `connection.json` or the runner's token, or change the runner's policy. A local administrator can do all of it, and can use the machine key: not defended against |
| **The bot user** | The Windows account the runner, and the apps it starts, run as | The runner starts only the apps its policy lists ([Desktop runs](security.md#desktop-runs)). Whatever Windows lets the bot user do, a run can |
| **Someone on the network** | See and send traffic between the parts | TLS on every connection of a machine or of n8n to RPA Control, except to `localhost` (the admin listener is plain HTTP, on the loopback by default); the runner's and the browser's tokens and certificate fingerprints; `-AllowFrom` on a direct runner |
| **Someone who can read a database** | Read n8n's or RPA Control's database, or a backup of either | n8n's credentials are encrypted; RPA Control keeps tokens, client keys and sessions only as SHA-256 hashes, but the key its replicas share is there as it is ([Accepted risks](#accepted-risks)). The Data Tables, the run log and the audit outbox are readable as they are ([Who may read a backup](backup-and-restore.md#the-stores)) |

## The boundaries

### n8n and the people who use it

- **Crosses:** workflows and node settings from editors; approvals from approvers.
- **Authenticated by:** n8n's own sign-in and sharing. The import form uses n8n's sign-in or, as an option, Basic Auth;
  an approval email carries a bearer link ([Approval](security.md#signing-and-approval)).
- **Checked:** Sign Steps signs only for an approver on its **Approver Allowlist**, and only the steps the review page
  showed. A key-pair approval names the n8n instance, the bot, its version and the RPA Site Login it is for (desktop
  steps: the app); Run Steps
  refuses with `script_untrusted` an approval for another instance (reason `bind_mismatch`), an edited row, a key the instance
  policy does not trust, and a version below the one **Revoked Versions** names.
- **Not defended:** a 0.2 shared key while it is kept, an agent connected through n8n's MCP as the owner, and Data
  Table write access ([Accepted risks](security.md#accepted-risks)). The approval link is a bearer link.

### n8n and the browser service

- **Crosses:** the steps of a run, as browser commands; the pages and their requests.
- **Authenticated by:** the RPA Browser credential's token and, where given, the certificate fingerprint of the
  endpoint.
- **Checked:** in n8n's process, every request against the sites and writes the run may use, and every redirect hop
  against addresses on your own network ([Browser runs](security.md#browser-runs)).
- **Not defended:** what a page does on a GET, and DNS lookups by a remote browser
  ([Accepted risks](security.md#accepted-risks)).

### n8n and RPA Control

- **Crosses:** desktop runs, from n8n's worker to a machine and back; the machine list.
- **Authenticated by:** a client key (`rpa_ck_…`), over HTTPS and WSS (plain HTTP only to `localhost`). The credential sends the key only to the
  address it is bound to ([TLS and the one address](../../images/control/README.md#tls-and-the-one-address)), and
  trusts RPA Control's certificate through public CAs or its **CA Certificate**.
- **Checked:** the key's pools: a key reaches no machine of another pool. Every data channel gets two `bot.run` records
  that RPA Control writes itself.
- **Not defended:** the run metadata a worker declares is recorded as sent, not verified
  ([Events](audit-events.md#events)).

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
  single sign-on.
- **Checked:** the console's role (`viewer`, `operator`, `admin`), a CSRF token on every change; every use of the admin
  key is an audit event `key.use`, and refused requests are counted ([Admin API](../../images/control/README.md#admin-api)).
- **Between two replicas:** the replica that does not lead passes admin requests to the leader, encrypted and
  authenticated under a key the replicas share through the database; the leader refuses an envelope it saw before, one
  for another term, or one more than 30 s off its clock ([Two replicas](../../images/control/README.md#two-replicas)).
- **Not defended:** whoever can write RPA Control's database ([Two replicas](../../images/control/README.md#two-replicas)).
  Whoever can read it, or a backup of it, holds the key the replicas share, so with a view of the traffic between the
  replicas they can read the admin requests passed on ([Accepted risks](#accepted-risks)).

### The identity provider and the console

- **Crosses:** the ID token of a user who signs in.
- **Authenticated by:** the authorization code flow with PKCE; RPA Control checks the ID token's signature, issuer,
  audience, expiry and nonce ([How sign-in is protected](../install/rpa-control-console.md#how-sign-in-is-protected)).
- **Not defended:** a role taken away at the identity provider holds until the session ends, at most 8 hours
  ([What the roles may do](../install/rpa-control-console.md#what-the-roles-may-do)).

### RPA Control, the RPA node and the SIEM

- **Crosses:** audit events, as JSON lines over HTTPS.
- **Authenticated by:** `X-RPA-Signature`, an HMAC-SHA256 of the body with a key the sender and the receiver share; the
  receiver's certificate ([Checking the signature](audit-events.md#checking-the-signature)).
- **Checked:** no event holds a secret; RPA Control replaces anything of the shape of its own secrets with
  `[redacted]`; the outbox's trigger refuses to change or drop an undelivered event.
- **Not defended:** the database's owner role or a superuser can remove that trigger
  ([Delivery](audit-events.md#delivery)); the RPA node's events wait only in the memory of the n8n process
  ([Events of the RPA node](audit-events.md#events-of-the-rpa-node)).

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
  refuses any other process a listener there (seen on Windows Server 2022 and 2025; the windows job tests it).
- **Not defended:** a local administrator. With nobody signed in, a connection to the runner's port signs the bot user
  in before the token is checked ([Who can reach the ports](../install/windows.md#who-can-reach-the-ports)).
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
| **A stolen client key** | Revoke the key or one of its values: refused at once, its connections ended; the key reaches only its pools; it is sent only to the address it is bound to; every run names the key and value in `bot.run` | [Admin API](../../images/control/README.md#admin-api); `images/control/test/admin.test.js`, `packages/n8n-nodes-rpa/test/desktop.test.ts` |
| **A stolen enrollment token** | Stored as a hash, for one pool; one use and 24 hours unless it was made wider (500 uses and 168 hours at most); `control token revoke` ends it; every enrollment is an alert `machine.enroll`. With approval of new machines off (the default), the machine is `active` at once and is given its pool's runs, with the values those runs send it; `RPA_CONTROL_APPROVE_NEW_MACHINES=1` holds it as `pending` until an admin approves it, as the fleet guide sets up ([Enrollment tokens](../install/windows-fleet.md#4-enrollment-tokens)) | [Enrollment](../../images/control/README.md#enrollment); `images/control/test/enroll.test.js` |
| **A hostile machine** | It reaches only its pool's runs; `control revoke` refuses it and its key for good; a clone of an enrolled machine is refused while the original answers (`machine.duplicate`); its claims about a run are its own, and an approval is decided in n8n, not on the machine | [Desktop runs](security.md#desktop-runs), [Errors](rpa-control-protocol.md#errors); `images/control/test/machine-leg.test.js` |
| **A hostile page or desktop app steering AI repair** | Nothing a repair makes runs as approved before a person approves it; until then every browser write is blocked and a desktop repair runs only in the runner's repair and probe modes; during a repair and its proof, an address that names a destructive action ends the run | [Approval](security.md#signing-and-approval), [Desktop runs](security.md#desktop-runs); `packages/engine/test/run-writes.test.ts`, `packages/engine/test/prove.test.ts`, `packages/engine/test/desktop-repair-marks.test.ts` |
| **A secret reaching a log, an audit event or the model** | The engine masks every secret of a run in outputs, errors, logs and traces; screenshots paint over masked values; RPA Control's logs and events redact the shapes of its own secrets; no audit event holds a secret | [Browser runs](security.md#browser-runs), [Desktop runs](security.md#desktop-runs), [Event format](audit-events.md#event-format); `packages/engine/test/secrets.test.ts`, `packages/engine/test/desktop-repair-pictures.test.ts`, `images/control/test/log.test.js`, `images/control/test/secret-scan.test.js` |
| **A replica impersonating the leader** | The lease row and its `epoch`, checked in the same transaction as every leader's write; requests passed between replicas are encrypted and authenticated, and refused when seen before, for another term or off in time; a takeover is the event `control.failover` | [Two replicas](../../images/control/README.md#two-replicas); `images/control/test/leader.test.js`, `images/control/test/admin-forward.test.js` |
| **Traffic recorded today, decrypted later with a quantum computer** | TLS 1.3 with a hybrid ML-KEM key exchange wherever both ends have it: RPA Control and n8n on Node.js 22.20 or later offer `X25519MLKEM768` first; `RPA_CONTROL_TLS_POST_QUANTUM=require` (the Helm chart's `control.tls.postQuantum: require`) makes RPA Control's service listener refuse every connection without one; the RPA Control credential test names the key exchange. Signatures (approvals, machine identity, certificates) are not post-quantum | [Post-quantum cryptography](security.md#post-quantum-cryptography); `images/control/test/tls.test.js`, `packages/n8n-nodes-rpa/test/credentials.test.ts`, `deploy/helm/rpa-browser/tests/assert.mjs`, `deploy/test/kind-e2e.sh` |
| **An editor avoiding the audit trail** | The node's audit settings live only in the instance policy: no parameter, credential, expression, **Continue On Fail** or error branch turns an event off; `audit.required` makes an approval or a run wait for the receiver; RPA Control writes `bot.run` for every data channel whatever the node is set to. Changes an editor makes in n8n itself (a workflow, a credential, a Data Table row) are not events of the RPA node; what they lead to is recorded. **Require Signed Steps** is a setting of the node, so whoever may edit the workflow can turn it off; no event records the setting. A run's `bot.run` names a `keyFingerprint` only when a key-pair approval verified, so a run whose events name none did not run on one: it ran unsigned or on a 0.2 approval, or was refused | [Events of the RPA node](audit-events.md#events-of-the-rpa-node), [Audit events](instance-policy.md#audit-events); `packages/n8n-nodes-rpa/test/audit.test.ts`, `images/control/test/audit.test.js` |

## Accepted risks

The risks the project accepts are written where they apply. This page does not restate them. The findings of an
earlier review and the risks it left are in [Security review (October 2026)](../security-review.md).

- [Accepted risks](security.md#accepted-risks) in the security reference: a 0.2 shared key while it is kept; an agent
  connected as the owner can sign; the test-run and MCP refusals are tripwires, not walls; GET side effects; DNS
  lookups; Data Table write access; secrets drawn inside images or canvas; evidence, change lists and step intents as the run reported
  them; retries; a compromised RPA Control; a proxy that inspects TLS where no CA is pinned; a run that waits holding
  a worker slot; the break-glass admin key; an audit receiver down for more than seven days.
- [Desktop runs](security.md#desktop-runs): ordinary app data reaches the chat model's provider; text drawn without UI
  Automation cannot be checked; an unlisted command may be clicked once before approval in probe mode.
- [Who can reach the ports](../install/windows.md#who-can-reach-the-ports): the browser's token on a Windows machine
  acts as the bot user; a connection to the runner's port signs the bot user in before the token is checked.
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

## Out of scope

- **n8n itself:** its sign-in, sharing, roles, encryption of credentials and its own logs. Whoever administers n8n
  holds every credential, the signing key among them.
- **The hosts:** the operating systems, containers and Kubernetes clusters the parts run on, and Postgres and Redis.
  Whoever controls a host controls what runs on it.
- **The Windows machine's administrators** and Windows itself.
- **The identity provider, the SIEM and the chat model provider:** how they keep what they receive.
- **The sites and apps the bots use:** what they do with what a bot sends them.
