# Backup and restore

**For:** whoever runs n8n with the RPA node, RPA Queue, RPA Control and the Windows machines. **What:** what each store holds, how
to back it up and restore it, and what a restore to an earlier point does to running bots, enrolled machines, work
queue items and waiting approvals.

What this page says about loss and recovery follows from how the parts work; none of it is a measured number.

**Contents:** [The stores](#the-stores) · [n8n](#n8n) · [The signing key pair and the instance policy](#the-signing-key-pair-and-the-instance-policy) ·
[RPA Queue's database](#rpa-queues-database) · [RPA Control's database](#rpa-controls-database) · [RPA Control's secret files](#rpa-controls-secret-files) ·
[Windows machines](#windows-machines) · [What survives a restart](#what-survives-a-restart)

## The stores

| Store | What it holds | How often it changes | What you lose without it |
|---|---|---|---|
| n8n's database | The credentials (encrypted), the Data Tables `playwright_steps` (every bot's versions: approved, waiting and earlier) and `playwright_runs` (the run log), the workflows (**RPA: Operations** among them), the executions that wait for an approver, each workflow's static data | With every approval, run and edit | Every approval and every credential: each bot must be approved again |
| n8n's encryption key | The key n8n encrypts the credentials with: `N8N_ENCRYPTION_KEY` when you set it (required in queue mode), else the key n8n made on its first start, in the `config` file of the compose stack's `n8n_data` volume | Only when you change it | Every credential, the approval keys and the RPA Control client key among them |
| The signing key pair | The private key in **RPA Step Signing**; its public key in **RPA Step Verification** and, by fingerprint, in the instance policy | When you rotate it | The private key: new approvals until you make a new key. The public key: the bots it approved |
| The instance policy file | Trusted keys, allowed services, audit settings. No secret | When an administrator edits it or runs `keys trust`, `keys retire` or `keys revoke` | With `RPA_POLICY_FILE` still set, no RPA operation runs |
| The node's audit key file (`audit.hmacKeyFile`, or `audit.clientKeyFile` through RPA Control) | The key that signs the node's audit deliveries, or the audit key it posts them to RPA Control with | When you change it | No RPA operation runs until it is back, with a policy that names it |
| RPA Redis, when you use it | Login breakers, run locks, sign-in counts and repair stops, under keys that start with `playwrightGuard:` | With every run that signs in | The breakers: a login a site refused may be tried once more |
| RPA Queue's database | The work queues and their items, the client keys for them as hashes, the audit outbox, the leader row | With every queue item and key | Every queue item, with its payload, and the audit events not yet delivered; every client key must be made again |
| RPA Queue's files (compose: the volumes `rpa_queue_tls`, `rpa_queue_database`, `rpa_queue_ca`) | Its TLS certificate and key, the certificate of its private authority, the database password | Only when you make a new certificate | A new certificate, and its authority pasted into the RPA Queue credential ([below](#rpa-queues-database)) |
| RPA Control's database | Machines and their public keys, enrollment tokens and client keys as hashes, the audit outbox (with the RPA node's events posted to it), the leader row, console sessions as hashes, the records of resumable channels | With every enrollment, admin change and run, and with heartbeats | Every machine must enroll again and every client key be made again; the audit events not yet delivered are gone |
| RPA Control's secret files | Admin key, audit key, metrics token, TLS certificate and key, database password, the console's client secret | When you rotate them | Each can be made again ([below](#rpa-controls-secret-files)) |
| Each Windows machine | Its machine key, `connection.json`, `install.json`, the bot user's password, the runner's policy, token and certificate | The policy, when an administrator changes it | The machine enrolls again and its policy is set again |

**Who may read a backup.** A backup holds what its store holds. A backup of n8n's database and the encryption key
together give every credential, so keep the key apart from the database backups, as you keep it apart from the
database. In the compose stack n8n keeps its key in the `config` file of the `n8n_data` volume, next to its database:
the key it made on its first start, or `N8N_ENCRYPTION_KEY` when you set it (`docker-compose.yml` says so). So a backup
of that volume holds key and data together: protect it like the key. RPA Control's database holds enrollment tokens, client
keys and console sessions only as SHA-256 hashes, but a copy of it is still a copy of the database. A copy of RPA
Queue's database holds each work queue item's payload and result as the workflows sent them. Protect each copy as you
protect the database itself
([Two replicas](../../images/control/README.md#two-replicas) says what whoever can read and write that database can do).

## n8n

### What it holds for RPA

- **Credentials**, encrypted with n8n's encryption key: RPA Step Signing (the private key that approves), RPA Step
  Verification (public keys and **Revoked Versions**), RPA Control and RPA Queue (each a client key), RPA Site
  Login, RPA Secret Variables, RPA Browser, RPA Desktop Runner and RPA Redis.
- **Data Tables**: `playwright_steps`, where a bot's `active` row is the version that runs and a `pending` row waits
  for its approver ([Data Tables](templates.md#data-tables)); `playwright_runs`, the run log; `rpa_typed_codes`, when you
  use the one-time sign-in code workflow.
- **Waiting approvals**: **RPA: Approve by email** waits for the approver's answer in an n8n execution, next to the
  version's `pending` row.
- **Static data** of each workflow: the login breakers (`playwrightLoginBreakers`) when there is no RPA Redis, and in
  **RPA: Operations** the alerts it has mailed and its last retention passes.

Nothing of this can be made again without people: an approval needs its approver, and the run log is history.

### Back it up

Back up n8n's database as n8n's own documentation says for the database you use: in the compose stack it is in the
`n8n_data` volume, in queue mode it is n8n's Postgres.

- **The compose stack.** By default the `n8n_data` volume holds the key too, in its `config` file. A backup of the
  volume holds key and data together: keep it where only those who may read every credential can read it. To back up
  the database alone, you need the key as well: set `N8N_ENCRYPTION_KEY` in `.env` from your secret store before n8n's
  first start, and keep it there, apart from the backups.
- **Queue mode, Kubernetes and ECS.** `N8N_ENCRYPTION_KEY` is set from your secret store. Keep it there, apart from the
  backups.

With RPA Redis, the breakers live in Redis and are not part of n8n's backup.

### Restore

Restore the database with the same encryption key: in the compose stack, the whole `n8n_data` volume (its `config`
file holds the key) or the same `N8N_ENCRYPTION_KEY`, elsewhere the same `N8N_ENCRYPTION_KEY`. Without it n8n cannot
read any credential, and the security
reference's [If the signing key is lost or changed](security.md#if-the-signing-key-is-lost-or-changed) applies. Restore
n8n as the same instance: a key-pair approval names n8n's instance id, and Run Steps refuses it on an n8n with another
instance id (`script_untrusted`, reason `bind_mismatch`). n8n keeps its instance id in its database, or takes it from `N8N_INSTANCE_ID`, so
restoring n8n's database keeps it. With a new database and no `N8N_INSTANCE_ID`, n8n sets its id again, and it can
differ from the old one: then every key-pair approval refuses with `bind_mismatch` until it is re-signed
([below](#rebuilt-on-a-new-database)).

### Rebuilt on a new database

When n8n is rebuilt on a new database and the rows of `playwright_steps` are brought back into it, the rows are the
same but n8n's instance id is new, so every key-pair approval refuses with `bind_mismatch`. Nothing needs to be
approved again, and nothing is copied from the old n8n beyond what you restored:

1. Keep the same key pair, a requirement: the private key that made the approvals in **RPA Step Signing** and its
   public key in **RPA Step Verification** (and in the instance policy's `signing.trustedKeys` when it lists any).
   Only an approval made with the key pair of that RPA Step Signing is re-signed: one made with any other key, even a
   key the new n8n trusts, is approved again instead.
2. Set up **RPA: Approve by email** ([Templates](templates.md#rpa-approve-by-email)) with those credentials and the
   RPA Site Login of each group of bots.
3. Open its **Re-sign approvals** page ([Templates](templates.md#re-sign-approvals)). It lists the active rows made on
   another instance with that same key pair whose approval verifies for their steps, name and version, unexpired and
   not in **Revoked Versions**. Read the list, and choose **Re-sign these approvals**. Each is signed
   again for this instance and the page's Site Login: the same steps, approver and AI choices, an expiry no later than
   before, and the instance it came from. Its row keeps everything but `signature`. A row whose steps that Site Login
   does not allow is refused and named on the last page; re-sign it from the copy of the workflow that has its Site
   Login.

Each re-signing is a `bot.rebind` audit event ([Audit events](audit-events.md)). The same page brings rows over from
another n8n, on one condition: their approvals were made there with the same key pair as RPA Step Signing here.
Download `playwright_steps` as CSV there, import the file into an empty
`playwright_steps` here, then open the page. Against n8n 2.45 the CSV download and import keep every value an approval
signs byte for byte, steps with quotes, commas, line breaks, edge spaces and leading `=`, `+`, `@` or `-` included; an
empty `approvedAt` or `expiresAt` comes back empty (null). Import into an empty table: a bot with two `active` rows is
not listed until one of them is left. The instance id is a guard against mistakes between environments, not a wall
([Security](security.md#signing-and-approval)).

### After a restore to an earlier point

What changed after the backup is gone from n8n, and what was undone comes back:

1. **Approvals made after the backup** are gone. Each bot runs the version that was `active` at the backup, and a Run
   Steps node whose **Expected Version** names a newer one runs nothing. Import and approve those versions again.
2. **Approvals that waited at the backup** wait again: their rows are `pending` once more, and an answer the approver
   gave after the backup is not in the restored data. Ask the approver again.
3. **Approval mails sent after the backup** belong to executions the restored n8n does not have, and their `pending`
   rows are gone: send those versions for approval again.
4. **Revoked Versions** on RPA Step Verification is as it was at the backup: a version you revoked after it runs again.
   Enter it again.
5. **Credentials you changed after the backup** hold their old values: a new RPA Control client key, a new browser
   token, a new signing key. Enter the current ones again.
6. **Login breakers** that opened after the backup are closed in the restored static data, so a login a site refused may
   be tried once more ([Login breaker and run lock](operator.md#login-breaker-and-run-lock)).
7. **Rows RPA: Operations deleted after the backup** are back: `playwright_runs` rows past its **Retention days** (90
   by default) and `rejected` or `superseded` rows of `playwright_steps`. Its next daily pass deletes them again. An
   alert it mailed after the backup is not in its restored static data, so it may mail that alert again.

## The signing key pair and the instance policy

**Where they are.** The private key is only in RPA Step Signing, in n8n's database. `keys rotate --out <file>` writes a
new one once, to a file only its user can read, for you to paste into RPA Step Signing and then delete
([Key commands](security.md#signing-and-approval)). There is no copy of the private key to keep: it is only in RPA Step
Signing, the setup command never prints it, and the file `keys rotate --out` writes is deleted once pasted. n8n's own
backup protects it, n8n's database with its encryption key kept apart from it (or, in the compose stack, the whole
`n8n_data` volume, protected like the key): without that backup, a lost n8n means
a new key pair and every bot approved again. The public key is in RPA Step Verification, and the instance policy's
`signing.trustedKeys` lists its fingerprint. Neither is secret.

**A lost private key** stops approving, not running: Run Steps checks an approval with the public keys of RPA Step
Verification and never reads RPA Step Signing. What stops and how to make a new key and approve every bot again when
the key or n8n's credentials are lost: [If the signing key is lost or changed](security.md#if-the-signing-key-is-lost-or-changed).
To change a key you still have, and for a key whose private key may have leaked: [Rotate the signing key](security.md#rotate-the-signing-key).

**The policy file** holds no secret. Keep it under version control or in your configuration management, and put the
same file on every n8n process ([Where it goes](instance-policy.md#where-it-goes)). The node reads it at each run, so a
restored file counts from the next run, without a restart.

**A restored older policy file** brings back the policy as it was:

- a key you took out with `keys revoke` or `keys retire` after that copy is trusted again, and the bots it approved run
  again;
- a key you added with `keys trust` after it is not trusted, and its bots refuse with `script_untrusted` (reason `key_untrusted`);
- the allowed services, `desktop.direct`, `maxApprovalDays` and the `audit` settings are the old ones.

Run every `keys revoke`, `keys retire` and `keys trust` you ran after that copy again, and compare the file with the one
you meant to have. With the policy's `audit` key, each of those commands sent an event (`key.revoke`, `key.retire`,
`key.trust`) to your SIEM, which lists them; a change the command reported as not audited is not among them
([Events of the key commands](audit-events.md#events-of-the-key-commands)). Its [policy hash](instance-policy.md#the-policy-hash) changes with it: the node's audit events carry
the hash, so your SIEM shows which file each n8n process ran.

**The node's audit key file** (`audit.hmacKeyFile`, or `audit.clientKeyFile` when the node posts its events to RPA
Control): without it, a policy that names it is not valid and no RPA operation runs. For `audit.hmacKeyFile`, make a
new key, give the same key to the receiver, and put the file back where the policy names it. For
`audit.clientKeyFile`, make a new audit key on RPA Control (`control key create --audit`), save it in that file, and
revoke the old key (`control key revoke <id>`) ([Audit events](instance-policy.md#audit-events)).

## RPA Queue's database

RPA Queue holds the work queues. Its database has the same tables as RPA Control's
([What it holds](#what-it-holds)): the work queues, their items and the client keys for them are in it, and the
machine side's tables stay empty. What a restore to an earlier point does to the items, and what to do
after it, is the same as for RPA Control: [What a restore to an earlier point does](#what-a-restore-to-an-earlier-point-does),
the work queue items, and step 9 of [What to do after the restore](#what-to-do-after-the-restore). Back it up as often
as you can afford to lose the items added since.

In the compose stack ([RPA Queue: install](../install/rpa-queue.md#4-back-up-and-restore)):

```sh
docker compose exec -T rpa-queue-db pg_dump -U rpa_queue -d rpa_queue --format=custom > rpa_queue.dump
```

To restore, turn off the workflows that start with an **RPA Queue Trigger**, stop RPA Queue
(`docker compose stop rpa-queue`), restore into an empty database as for RPA Control below, with `rpa-queue-db` and
`rpa_queue` in place of `control-db` and `rpa_control`, and start it again (`docker compose start rpa-queue`).

Its files need no backup. The private key of its authority is never written, so its certificate cannot be issued again,
but a new one is one command: `docker compose run --rm rpa-queue-init init --new-certificate`, then paste the new
`ca.pem` into the CA Certificate field of the RPA Queue credential
([A new certificate](../install/rpa-queue.md#5-a-new-certificate)). The database password stays in its volume beside
the database it was set up with. Client keys are bound to the name `rpa-queue`, which a new stack keeps. The admin key
in `rpa-queue-secrets` needs no backup either: it always has an end, and a new one is made the same way
([The admin key](../install/rpa-queue.md#7-the-admin-key)).

## RPA Control's database

### What it holds

| Table | What it holds |
|---|---|
| `machines` | Each enrolled machine: name, pool, public key, status (`pending`, `active`, `revoked`, `released`), version, when it was last seen, the token it enrolled with |
| `revoked_keys` | The public keys of revoked machines: never accepted again |
| `tokens` | Enrollment tokens as SHA-256 hashes, with their pool, uses left and expiry (168 hours at most) |
| `client_keys` | Client keys: the SHA-256 hash of each value (one, or two while a key is rotated), the pools and queues it reaches or that it is an audit key, the pools a read-only key reads, expiry, when it was revoked |
| `queues` | Each work queue: its name, how many attempts an item gets, the longest lock a claim gets, how many days finished items are kept, and in RPA Queue what it feeds |
| `queue_targets` | In RPA Queue, what the work queues feed (the browser service or a Windows pool), each with its limit on runs at once and who set it. Empty in RPA Control |
| `items` | The items of each work queue: reference, payload, priority, status (`new`, `deferred`, `in_progress`, `done`, `failed`, `review`), attempts, the lock and the client key that holds it, the result or error |
| `audit_outbox`, `audit_sequences` | Audit events until they are delivered (the RPA node's events posted with an audit key among them), and the numbering of the events RPA Control writes |
| `leader`, `forward_key` | The lease that decides which replica leads, and the key the replicas share to pass admin requests on ([Two replicas](../../images/control/README.md#two-replicas)) |
| `sessions` | Console sessions, as the SHA-256 of the cookie's value |
| `channels` | RPA Control's records of the resumable data channels it opened (no secret) |
| `settings` | The state of audit delivery that `control audit` shows, and the service the database belongs to |

Machines, tokens and client keys can be made again, at the cost of enrolling each machine again and changing each RPA
Control credential in n8n. Audit events that were not delivered cannot: the outbox is the only copy until the SIEM has
them ([Delivery](audit-events.md#delivery)). The SIEM's copy is the record of truth for the rest. Work queue items
cannot either: the database is their only copy, with their payload and result. The workflow that added them can add
them again only if it still has what it added.

### Back it up

Use your Postgres's own backups, with point-in-time recovery where it has it. The [`aws-ecs-control`](../../deploy/terraform/modules/aws-ecs-control/README.md) module's database
keeps 7 days of backups and a final snapshot
([module README](../../deploy/terraform/modules/aws-ecs-control/README.md)). A dump is made with `pg_dump` as the owner
role. In the compose stack:

```sh
docker compose exec -T control-db pg_dump -U rpa_control -d rpa_control --format=custom > rpa_control.dump
```

Back it up at least as often as you enroll machines and change keys. The outbox changes with every run (two `bot.run` events each): a
backup does not replace delivery to a SIEM.

### Restore

1. If the old database can still be read, look at `control audit` first: events that wait there are lost with it.
   Let them be delivered if you can.
2. Stop every replica of RPA Control: in the compose stack `docker compose --profile control stop control`; on
   Kubernetes scale its Deployment to 0. Runs that go through it end with an unknown outcome, and n8n does not run them
   again by itself.
3. Restore into an empty database, as the owner role (on a two-role setup the runtime role must exist, as at install:
   [Database roles](../../images/control/README.md#database-roles)). In the compose stack:

   ```sh
   docker compose exec -T control-db dropdb -U rpa_control rpa_control
   docker compose exec -T control-db createdb -U rpa_control rpa_control
   docker compose exec -T control-db pg_restore -U rpa_control -d rpa_control < rpa_control.dump
   ```

4. Start RPA Control with the release the backup was made with, or a later one: the migration step brings an older
   schema up to date. A database from release 0.3.0 is refused, as there is no upgrade from it. A schema from a later release is refused unless you roll back one release with
   `RPA_CONTROL_ALLOW_NEWER_SCHEMA=1` ([Upgrade and roll back](../install/rpa-control-kubernetes.md#7-upgrade-and-roll-back)).
   In the compose stack: `docker compose --profile control up -d`.
5. The replica that starts first takes the lease from the row the backup holds, and records `control.failover`.

### What a restore to an earlier point does

Everything RPA Control decides comes from its database, so the database at the backup decides again:

- **A machine enrolled after the backup** is unknown. Its connection is refused `unauthorized`, and it backs off and
  tries again (at most 60 seconds apart), for good. It must enroll again.
- **A machine revoked after the backup** is `active` again, and its key is accepted again. A revoked machine is parked
  and asks again every 60 to 90 minutes ([Errors](rpa-control-protocol.md#errors)), so it comes back on its own.
- **A machine approved or released after the backup** has its old status again.
- **An enrollment token made after the backup** is unknown. **A token ended after the backup** works again until its
  expiry, and the uses spent after the backup are there again.
- **A client key made after the backup** is unknown, and n8n's runs through it are refused. **A client key revoked
  after the backup** works again, and so does a value you ended. A value made by a rotation after the backup is unknown.
- **Audit events** written after the backup are gone from the outbox: those already delivered are in your SIEM, the
  rest are lost. Events the backup holds as undelivered that were delivered later are sent again with the same `id`, and
  the receiver drops the repeats. New events are numbered under a new `instance` (one per process start), so they do
  not clash with the old ones.
- **Console sessions** in the backup count as idle since it was made: a restore more than 30 minutes after the backup
  ends them all. Within 30 minutes, a session that signed out after the backup works again for whoever holds its cookie.
- **The records of resumable channels** are those of the backup; RPA Control deletes them once their lease has passed.
- **Work queue items** are as they were at the backup:
  - An item added after the backup is gone. A workflow that adds it again under the same reference adds it once: a
    reference the queue holds is skipped.
  - An item that was `new` at the backup and claimed or finished after it is `new` again, and runs again. A bot that
    still works on it is refused when it reports (`lock_lost`), as its lock is not in the restored database.
  - An item that was `in_progress` at the backup goes to `review` once its lock has run out, never back to `new`,
    unless the bot that holds that lock reports first. In `review` it waits for a person, or for a late report from
    that bot, which ends the review.
  - An item decided or finished after the backup has its old status, and a `done` or `failed` item deleted by the
    queue's retention after the backup is back until the next deletion.

### What to do after the restore

Do steps 1 to 4 as soon as RPA Control runs: until then, what you revoked after the backup is accepted again. The audit
events your SIEM received after the backup tell you what changed: `machine.revoke`, `machine.release`,
`machine.approve`, `machine.enroll`, `token.create`, `token.revoke`, `client-key.create`, `client-key.rotate`,
`client-key.revoke-value` and `client-key.revoke` ([Events](audit-events.md#events)).

1. Revoke again every machine revoked after the backup: `control revoke <name>`.
2. Revoke again every client key and every client key value ended after the backup: `control key revoke <id>`, or with
   `--value <value id>` for one value.
3. End again every enrollment token ended after the backup and not yet expired: `control token revoke <id>`.
4. Release or approve again the machines released or approved after the backup: `control release <name>`,
   `control approve <name>`.
5. Make again the client keys made or rotated after the backup (`control key create`, `control key rotate <id>`) and
   paste each into its RPA Control credential in n8n.
6. Enroll again every machine enrolled after the backup. On the machine, in an administrator PowerShell:
   `& "C:\Program Files\RPA Runner\rpa.cmd" enroll -ControlUrl <address>`, with a new token of its pool
   ([The rpa command](../install/windows.md#5-the-rpa-command)); it makes a new key. When it answers `name_taken`, the
   restored database still holds that name with an older key: `control release <name>` first.
7. If the restore came within 30 minutes of the backup, sign everyone out of the console: a database administrator runs
   `DELETE FROM sessions` in RPA Control's database, as its owner or runtime role, and every console session ends at
   once ([What the roles may do](../install/rpa-control-console.md#what-the-roles-may-do)).
8. Check that the machines are back (`control machines`) and that the audit backlog goes down (`control audit`).
9. With work queues, compare each queue with what your workflows did after the backup, before you turn the workflows
   with an **RPA Queue Trigger** on again. RPA Queue records no event when an item is added or done: the
   `queue.item.failed`, `queue.item.review` and `queue.item.resolve` events your SIEM received after the backup name
   those items by queue, id and reference, and n8n's executions show the rest. Add again, by reference, the items added
   after the backup. An item that is `new` again but was finished after the backup runs again once its workflow is on:
   decide whether that is harmless for its site. Only an item in `review` can be decided by hand:
   `control item resolve <id> --to new|done|failed`, or the console's Queues page with the admin role.

Every command runs as `docker compose exec control /opt/rpa-control/entrypoint.sh control <command>` in the compose
stack (the work queue commands of step 9 in RPA Queue, with its admin key on:
`docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control <command>`), and as on [Admin commands](../install/rpa-control-kubernetes.md#6-admin-commands) elsewhere.

## RPA Control's secret files

RPA Control reads its secrets from files at start only, and none of them is in its database: a database restore leaves
them as they are. Keep them in your secret store. Its other settings, which are not secret, belong with your deployment
(the `.env` file, the values file or the Terraform inputs).

| File | If it is lost |
|---|---|
| The admin key (`RPA_CONTROL_ADMIN_KEY_FILE`) | Make a new one ([Changing the admin key](../../images/control/README.md#changing-the-admin-key)). Nothing else depends on it. |
| The metrics token (`RPA_CONTROL_METRICS_TOKEN_FILE`) | Make a new one and give it to whatever scrapes `/metrics` ([Metrics](../../images/control/README.md#metrics)). |
| The audit key (`RPA_CONTROL_AUDIT_HMAC_KEY_FILE`), and the `Authorization` value | Make a new key and give the receiver the same one. Events wait in the outbox while the receiver refuses them; after 7 days of failed delivery they are marked abandoned and kept ([Delivery](audit-events.md#delivery)). |
| The TLS certificate and key | A new certificate for the same name. A machine that pinned a CA accepts only a certificate that chains to that CA; for another CA, pin that CA with `rpa set-route -ControlCa` ([Changing the route](../install/windows-proxy.md#6-changing-the-route)). |
| The database URL or password | Set a new password for the role in Postgres and write it into the file. In the compose stack, write it into `database_password` and `postgres_password` alike. |
| The console's client secret | Make a new one at the identity provider. |

**Keep `RPA_CONTROL_PUBLIC_HOSTS`.** Machines sign for the host they dial, and client keys are bound to the first
entry ([TLS and the one address](../../images/control/README.md#tls-and-the-one-address)). An RPA Control restored
under another name is refused by every machine's signatures and every RPA Control credential in n8n.

## Windows machines

### What is on a machine

| What | Where | Can it move to another machine? |
|---|---|---|
| The machine key | The Windows machine key store: not exportable, usable by SYSTEM only | No: it is the machine's identity |
| `connection.json` | `C:\ProgramData\RPA Runner`: RPA Control's address, the machine id, the key's name, the pinned CA, the proxy; the proxy's credentials protected for this machine only (DPAPI, machine scope) | No: it names this machine's key and id |
| `install.json` | `C:\Program Files\RPA Runner`: the install's parameters, and records of what the install changed on this machine | No: it describes this machine |
| The bot user's password | An LSA secret, readable on this machine only, by administrators | No: set it again ([A new password](../install/windows-domain.md#4-a-new-password)) |
| The runner's policy | `C:\ProgramData\RPA Runner\policy.json`, with `policy-backups\` and `policy-changes\`. No secret | Yes: it is the one thing worth keeping elsewhere |
| The runner's token and certificate | `C:\ProgramData\RPA Runner`; the certificate is protected with the bot user's Windows profile | No: the install makes new ones |

([What the install changes](../install/windows.md#3-what-the-install-changes) lists every file.)

### Back it up

Keep two things off the machine: the runner's policy (`policy.json`, or the change files you applied with
`rpa policy apply`), and the install command you used. They are what you need to build the machine again.

Never copy a machine's key store, `connection.json`, `install.json` or LSA secrets to another machine, and never start
a copy of an enrolled machine's disk (a cloned virtual machine, a snapshot started elsewhere) beside it: every copy
claims to be that one machine ([Enroll at first boot](../install/windows-fleet.md#5-enroll-at-first-boot-never-image-an-enrolled-machine)).
RPA Control refuses the second connection while the first answers, and records `machine.duplicate`. A
snapshot of the machine is restored only in place of the machine.

### A machine rebuilt or replaced

A machine re-imaged or rebuilt has a new key: it enrolls again.

1. On RPA Control, if the old disk or a copy of it could still start, `control revoke <name>`, so that its key is never
   accepted again. Then `control release <name>`, which frees the name for a token of the same pool.
2. Install with a new enrollment token of that pool ([Through RPA Control](../install/windows.md#through-rpa-control),
   or [the MSI](../install/windows-fleet.md)). The machine gets a new key and a new machine id under the same name, so
   workflows that name it with **One Machine** go on as before.
3. Apply the runner's policy again, and give the bot user's password (for a domain user, the same account).

After a restore of RPA Control's database, see [What to do after the restore](#what-to-do-after-the-restore).

## What survives a restart

- **RPA Control's audit events** are written in the same database transaction as the change they record, so an event
  RPA Control accepted is in its database and survives a restart, delivered or not. Events with no change of their own
  (a machine's connection and disconnection, the end of a data channel, refused admin requests) that RPA Control could
  not write because its database did not answer wait in its memory, 10,000 at most, and are lost if it stops first. A data channel whose start record
  cannot be written is not opened ([Events](audit-events.md#events)).
- **The node's audit events** wait in the memory of the n8n process that made them. Sent straight to the receiver
  (`audit.hmacKeyFile`), each is tried for 60 seconds. Posted to RPA Control (`audit.clientKeyFile`), each waits until
  RPA Control has stored it, and from then on it is in RPA Control's outbox like its own events. On either route, those
  still waiting when the process stops are lost, unless `audit.required` covers that action, which then did not happen
  without its event ([Events of the RPA node](audit-events.md#events-of-the-rpa-node)).
- **Machines** connect again by themselves once RPA Control answers, backing off at most 60 seconds between attempts.
  A revoked or released machine asks again every 60 to 90 minutes.
- **Runs in progress** when RPA Control or its database stops: a run on a resumable data channel goes on only if RPA
  Control is back within the run's lease (60 seconds by default); any other run ends with an unknown outcome, and n8n
  does not run it again by itself ([Two replicas](../../images/control/README.md#two-replicas)).
- **What is lost in a restore** is what changed after the backup, or after the point you recover to: n8n's approvals and
  run log, RPA Queue's work queue items, keys and undelivered events, and RPA Control's enrollments, keys and
  undelivered events.
