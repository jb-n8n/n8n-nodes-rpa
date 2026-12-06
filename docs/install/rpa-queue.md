# RPA Queue: install

**For:** whoever runs the compose stack of this repository. **What:** RPA Queue in that stack: how to make a queue, connect n8n to it, back it up, renew its certificate, upgrade from 0.3.0 and go back, turn its admin key on, let it follow a Windows pool's machines and remove it.

RPA Queue is the work queue service. Workflows add items to a queue in it, and the **RPA Queue Trigger** starts a
workflow for each item, for browser bots and desktop bots alike.

Run the commands of this page in the repository folder, where `docker-compose.yml` is. How to build the workflows that
add and work the items: [Many items and long work](../guides/long-work.md#work-queues).

## 1. It starts with the stack

`docker compose up --build -d` starts RPA Queue with n8n, the browser and the sample site. It needs no setting in
`.env` and nothing typed by hand. It stays empty until you make a queue.

| Service | What it does |
|---|---|
| `rpa-queue-init` | Runs once at each `up`, then stops. It makes the database password, a private certificate authority and one certificate for the name `rpa-queue`. It keeps what is there already. |
| `rpa-queue-db` | RPA Queue's own PostgreSQL. It is not n8n's database and not RPA Control's. |
| `rpa-queue` | RPA Queue itself. It serves HTTPS at `https://rpa-queue` with that certificate. |

RPA Queue publishes no port. Only n8n and n8n's workers reach it, on a network of their own. The browser, the sample
site, Mailpit and RPA Control have no path to it or to its database. Only following a pool's machines, when you turn it
on, adds a network between RPA Queue and RPA Control (section 8).

Check that it runs:

```sh
docker compose ps rpa-queue rpa-queue-db
```

After a minute both show `(healthy)`. When one is missing, restarting or `unhealthy`, read why:

```sh
docker compose logs rpa-queue-init rpa-queue-db rpa-queue
```

## 2. Make a queue and connect n8n

Create n8n's owner account first, if this n8n is new (http://localhost:5678). Then one command makes a queue and the
**RPA Queue** credential in n8n:

```sh
RPA_QUEUE_KEY="$(docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4)" docker compose exec -e RPA_QUEUE_KEY n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem
```

What each part does:

- `queue-key invoices` makes the queue `invoices` when it is not there. It also makes a client key that reaches that
  queue and no other, and prints it once, alone: `rpa_ck_…@rpa-queue`.
- `--feeds browser` says that browser bots work the queue's items. A queue for desktop bots names its Windows pool
  instead: `--feeds pool:<name>`. What a queue feeds never changes.
- `--limit 4` is the most runs at once for everything that feeds the browser service. It is set by the first queue that
  feeds the browser. Later queues for the browser leave it out, or give the same number.
- 4 is the number of sessions the stack's browser service takes at once (`BROWSER_GATE_MAX_SESSIONS`, 4 by default,
  with 1 GiB of memory each in `docker-compose.yml`). The two belong together. With a higher limit, the runs past 4
  wait for a free browser session, and fail `busy` when none is free in time
  ([n8n operator reference](../reference/operator.md#where-the-browser-runs)).
- The key goes from `queue-key` straight into the environment of the setup command, as `RPA_QUEUE_KEY`. It is in no
  file, no flag and no shell history.
- `--queue https://rpa-queue` is RPA Queue's address inside the stack. `--queue-ca-file /run/rpa-queue/ca.pem` is the
  certificate of its private authority, which n8n's container has read-only.

The command makes the **RPA Queue** credential and tests it. Its last lines say
`RPA Queue is connected (credential "RPA Queue" (id …)). The test said: …`. If the address is RPA Control's, the
test says so, and the last lines give it as the reason. Pick that credential on the RPA Queue Trigger and the work
queue nodes of your workflows ([Many items and long work](../guides/long-work.md#work-queues)).

In the queue-mode stack (`docker-compose.queue.yml`), give the same command that stack's `-p` and `-f` flags. n8n's
workers have the certificate there too.

Name every queue you need now in that one command, with commas: `queue-key invoices,orders --feeds browser --limit 4`.
A credential holds one key, and a key reaches the queues it was made for and no other.

### A queue added later

The command of this section, run again, makes a new key, and the setup command keeps the RPA Queue credential your
project has. That key goes nowhere, and the credential's key does not reach the new queue. Make one key for every queue
the credential must reach, the old ones and the new one, and paste it into the credential:

```sh
docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices,orders --feeds browser
```

- `queue-key` makes `orders` and keeps `invoices`. A queue that is there must feed what `--feeds` names, and the limit
  is set already, so `--limit` stays out.
- It prints the new key once. In n8n, open the RPA Queue credential, paste the whole line into **Client Key** and save:
  n8n tests it.
- The old key keeps working until you revoke it with the admin key (section 7: `control key list`, then
  `control key revoke <id>`).

Queues that feed different things cannot be named in one command with `--feeds`. Make the new queue first, on its own:
`queue-key orders --feeds pool:finance > /dev/null`, with `--limit <n>` when no queue feeds that pool yet. Then name
every queue without `--feeds`, which keeps each as it is: `queue-key invoices,orders`. Revoke the key of the first
command with the admin key too.

## 3. The volumes

`rpa-queue-init` writes three named volumes. The database has a fourth.

| Volume | What it holds | Who reads it |
|---|---|---|
| `rpa_queue_tls` | `tls_cert.pem`, RPA Queue's certificate and its authority's, and `tls_key.pem`, its private key | RPA Queue only |
| `rpa_queue_database` | `database_password`, the database password | RPA Queue and `rpa-queue-db`, read-only |
| `rpa_queue_ca` | `ca.pem`, the certificate of the private authority. It is public. | n8n and its workers, read-only, at `/run/rpa-queue/ca.pem` |
| `rpa_queue_db_data` | The database: the queues and their items, the client keys as hashes, and the audit events | `rpa-queue-db` |

Docker names each volume after the project, for example `n8n-rpa_rpa_queue_db_data`. With another
`COMPOSE_PROJECT_NAME`, that name comes first instead.

The authority's private key is never written anywhere. Nothing can sign another certificate under it.

## 4. Back up and restore

The database is the only copy of the queue items, with their payload and result. Back it up as often as you can
afford to lose the items added since:

```sh
docker compose exec -T rpa-queue-db pg_dump -U rpa_queue -d rpa_queue --format=custom > rpa_queue.dump
```

Protect the dump as you protect the database: it holds every item's payload. The certificate, the password and the
admin key are not in it, and need no backup. A new stack makes its own, and a new certificate is one command (section 5).

To restore, turn off in n8n the workflows that start with an **RPA Queue Trigger**, then:

```sh
docker compose stop rpa-queue
docker compose exec -T rpa-queue-db dropdb -U rpa_queue rpa_queue
docker compose exec -T rpa-queue-db createdb -U rpa_queue rpa_queue
docker compose exec -T rpa-queue-db pg_restore -U rpa_queue -d rpa_queue < rpa_queue.dump
docker compose start rpa-queue
```

On a new host, make a new certificate after the restore and give n8n its authority (section 5). The keys in the dump
keep working: they are bound to the name `rpa-queue`, which stays the same. What a restore to an earlier point does to
the items, and what to check before the workflows run again:
[Backup and restore](../reference/backup-and-restore.md#rpa-queues-database).

## 5. A new certificate

The certificate is valid for 10 years. From 30 days before its end, `docker compose logs rpa-queue-init` says when it
ends. To replace it, or after a restore on a new host:

```sh
docker compose run --rm rpa-queue-init init --new-certificate
docker compose restart rpa-queue
```

The first command makes a new authority and a new certificate. It keeps the database password. Then give n8n the new
authority: print it with `docker compose exec n8n cat /run/rpa-queue/ca.pem`, and paste it into the **CA Certificate**
field of the RPA Queue credential in n8n. Until you do, n8n refuses RPA Queue's new certificate.

## 6. Upgrade from 0.3.0

If this stack runs RPA Control (the `control` profile), back up its database first. The upgrade migrates it, and
RPA Control 0.3.0 does not start on the migrated database. In this stack the backup is the way back
([Go back to 0.3.0](#go-back-to-030)).

```sh
docker compose exec -T control-db pg_dump -U rpa_control -d rpa_control --format=custom > rpa_control.dump
```

Then get the new release and make the stack again. With RPA Control, name its profile, so that RPA Control is built
again too:

```sh
git pull
docker compose --profile control up -d --build
```

Without RPA Control, leave out `--profile control`. With it, never leave it out: `up` without the profile leaves the
running RPA Control on 0.3.0. Then `control key create --read-only` (section 8) is an unknown option, and **Send to
Review After** fails on RPA Control's queues.

Compose builds the RPA Queue image and makes its volumes and networks. `rpa-queue-init` runs, then the database and
RPA Queue start. Nothing is typed by hand.

n8n is made again with the new package, and it now has the certificate of RPA Queue's authority and joins RPA Queue's
network. The browser service, the sample site and Mailpit are made again only when the new release changed them.
RPA Control is made again with the new release, and applies the new schema to its database when it starts
(`migrate-and-serve`). The queues it holds keep working for this release. In the queue-mode stack, give the command
that stack's `-p` and `-f` flags: n8n's workers get the new package too.

Then, in this order:

1. Run the setup command once, with the options you set this n8n up with
   ([Upgrade the node](../reference/operator.md#upgrade-the-node)).
2. If n8n has an instance policy with `services.control`, add `services.queue` with `https://rpa-queue`
   ([Upgrade from 0.3.0](../reference/instance-policy.md#upgrade-from-030)).
3. Make your queues in RPA Queue and the RPA Queue credential (section 2).
4. Run `setup --alerts <address>` once more, so that **RPA: Operations** reads RPA Queue's items in review too
   ([From 0.3.0](../reference/templates.md#rpa-operations)).
5. Move the work from RPA Control's queues:
   [Moving work queues to RPA Queue](rpa-control.md#moving-work-queues-to-rpa-queue).
6. Upgrade the Windows machines when it suits you ([Compatibility](../reference/compatibility.md#upgrade-from-030)).

### Go back to 0.3.0

Read it all before you start. There is no RPA Queue before this release, and this stack has no setting that lets
RPA Control 0.3.0 run on the migrated database.

1. Take `services.queue` out of the instance policy, if you added it. The 0.3.0 node does not know that key: with it,
   the policy is not valid there, and no RPA operation runs.
2. Turn following a pool's machines off, if you turned it on (section 8). RPA Control 0.3.0 does not know read-only
   keys: such a key reaches nothing there.
3. Turn off the workflows that use the RPA Queue credential. The 0.3.0 package has no RPA Queue credential, no version
   2.1 of the RPA node and no version 1.1 of the RPA Queue Trigger, and every node added since the upgrade has one of
   those versions. Those nodes are not made for 0.3.0: a workflow that must run there needs nodes added on 0.3.0. The
   items in RPA Queue stay in RPA Queue, in its volume, until you upgrade again. RPA Control's queues do not get them.
4. Go back to the files of 0.3.0: `git checkout v0.3.0`.
5. With RPA Control, restore the backup you took before the upgrade, as
   [Backup and restore](../reference/backup-and-restore.md#restore) says (steps 2 and 3), then start the stack:
   `docker compose --profile control up -d --build`. What RPA Control recorded since the backup is lost: machines
   enrolled since must enroll again, keys made since are gone, and items added to its queues since are lost
   ([What a restore to an earlier point does](../reference/backup-and-restore.md#what-a-restore-to-an-earlier-point-does)).
6. Without RPA Control: `docker compose up -d --build`.

The 0.3.0 files have no RPA Queue, so Compose names its containers as orphans and leaves them and their volumes as they
are.

## 7. The admin key

`queue-key` needs no admin key. The admin key is for what a person decides by hand:

- **An item in review.** An item whose bot failed after a write went out, or whose lock ran out, waits in `review` for a
  person. `control item resolve <id> --to new` runs it again, so a write that went out may be made twice. `--to done`
  or `--to failed` ends it. The id is in the review mail and in the output of **List Review Items**.
- **The most runs at once.** `control feeds list` shows what the queues feed, with the most runs at once, the runs in
  progress and the items ready. `control feeds set browser --limit <n>` changes the limit. A lower limit stops no run.
- **The client keys.** `control key list` shows them, never a key. `control key revoke <id>` turns one off at once.
- **A queue made by hand.** `control queue create <name> --feeds browser` makes a queue without a key.

It is off unless you turn it on, and it always has an end, so a key left behind stops working by itself. The key is a
file in the folder `rpa-queue-secrets` of this repository. The folder is in the repository with only its `.gitignore`,
so it is yours from the clone on, and what you put there is never committed or sent into an image build. Only RPA
Queue has it, read-only, at `/run/secrets/rpa-queue`. Make the key, readable by its owner only:

```sh
(umask 077 && printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > rpa-queue-secrets/admin_key)
chmod 600 rpa-queue-secrets/admin_key
```

RPA Queue runs as the image's user `node`, user id 1000, and reads the file as that user. On a Linux host where your
own user id (`id -u`) is not 1000, give the file to that id: `sudo chown 1000 rpa-queue-secrets/admin_key`. Without it
RPA Queue does not start once the key is on, and `docker compose logs rpa-queue` says
`cannot start: cannot read RPA_QUEUE_ADMIN_KEY_FILE (EACCES)`. Leave the folder as the clone made it: RPA Queue's user
must be able to open it to reach the file.

Add these two lines to `.env`, with a time a few hours from now, in UTC (an RFC 3339 time with a time zone):

```
RPA_QUEUE_ADMIN_KEY_FILE=/run/secrets/rpa-queue/admin_key
RPA_QUEUE_ADMIN_KEY_EXPIRES=2027-01-31T18:00:00Z
```

Then make RPA Queue again with the new settings. `docker compose restart` keeps the old ones.

```sh
docker compose up -d
```

The key and its rules are those of RPA Control's admin key
([RPA Control: install, step 4](rpa-control.md#4-turn-the-admin-key-on)). Then give the commands in RPA Queue's
container:

```sh
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control item resolve <id> --to new
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control feeds list
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control feeds set browser --limit 4
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control key list
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control key revoke <id>
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control queue create <name> --feeds browser
```

Without the two lines they say
`The admin key is off: set RPA_QUEUE_ADMIN_KEY_FILE and RPA_QUEUE_ADMIN_KEY_EXPIRES for RPA Queue.` After its time RPA
Queue refuses them: set a later time and run `docker compose up -d` again.

To turn it off, remove its two lines from `.env`, run `docker compose up -d`, and delete the file:
`rm rpa-queue-secrets/admin_key`.

## 8. Follow the machines of a Windows pool

A queue that feeds a Windows pool hands out its items whether the pool's machines are on or not. An item handed out
while the machine is off finds no machine. The work queue patterns then defer it, and it is ready again a minute or two
later. After 30 deferrals it goes to a person.

Turn this on, and RPA Queue asks RPA Control how many machines of each pool its queues feed are online and free. It
hands out an item of a pool only while one of its machines can take it. While the machines are off, the items wait in
the queue untouched: no attempt and no deferral is spent. Every rule is in
[Following a pool's machines](../../images/control/README.md#following-a-pools-machines).

It needs RPA Control in this stack, with the `control` profile and its admin key on ([RPA Control: install](rpa-control.md)).
RPA Queue asks, and RPA Control answers. RPA Control never connects to RPA Queue and holds no key of it.

1. Make a read-only client key on RPA Control for the pools the queues feed. It goes straight into a file that only you
   can read:

   ```sh
   (umask 077 && docker compose exec -T control /opt/rpa-control/entrypoint.sh control key create --read-only --pools finance | tail -n 1 > rpa-queue-secrets/control_key)
   ```

   Name every pool the queues feed, with commas. The key reads the machines and the capacity of those pools, and RPA
   Control refuses it everything else. RPA Queue takes a read-only key only: with any other key it hands out nothing to
   the pool and says why. On a Linux host where `id -u` is not 1000, also run
   `sudo chown 1000 rpa-queue-secrets/control_key`.
2. Add these two lines to `.env`. The second is RPA Control's address: `https://` and `RPA_CONTROL_HOST`, with
   `:RPA_CONTROL_PORT` when the port is not 443. It is the address after the `@` of the key.

   ```
   COMPOSE_FILE=docker-compose.yml:docker-compose.pool-follow.yml
   RPA_QUEUE_CONTROL_URL=https://rpa.example.com
   ```

   On Windows, separate the two files with `;` in place of `:`. With `COMPOSE_FILE` set, Compose no longer reads a
   `docker-compose.override.yml` by itself: add yours to the list if you have one.
3. If a private CA issued RPA Control's certificate, copy that CA's certificate, never its key, to
   `rpa-queue-secrets/control_ca.pem`, and add a third line. RPA Queue then trusts that CA alone for RPA Control.

   ```
   RPA_QUEUE_CONTROL_CA_FILE=/run/secrets/rpa-queue/control_ca.pem
   ```

4. Make RPA Queue and RPA Control again with the new settings:

   ```sh
   docker compose --profile control up -d
   ```

`docker compose logs rpa-queue` then says `the machines of a pool the work queues feed are followed` for each pool.
With the admin key on (section 7), `control feeds list` shows each pool's machines online, or why a pool cannot be
followed. Until RPA Queue has an answer for a pool, it hands out nothing to that pool.

What this changes in the stack:

- `docker-compose.pool-follow.yml` adds one network, `rpa-queue-control`, with RPA Queue and RPA Control on it and
  nothing else. It is internal, so RPA Queue still has no route out.
- On it, RPA Queue reaches RPA Control's service listener at `RPA_CONTROL_HOST`, the name in RPA Control's certificate.
- A Docker network has no direction, so RPA Control could reach RPA Queue's service listener too. RPA Queue answers
  there only over TLS and only with one of its own client keys, and RPA Control holds none. Neither admin listener and
  neither database is on the network.
- The key is a file in the folder RPA Queue already has, read-only. No new mount, and no secret in `.env`.

In the queue-mode stack, add `-f docker-compose.pool-follow.yml` after that stack's other files, and give RPA Control's
address with that stack's port: `RPA_QUEUE_CONTROL_URL=https://rpa.example.com:38090` (`RPA_QUEUE_CONTROL_PORT`).

To turn it off, remove the lines from `.env` and run `docker compose --profile control up -d`. Then delete the key file,
and revoke the key on RPA Control: `control key list` shows its id, and `control key revoke <id>` ends it.

## 9. Audit events

RPA Queue keeps its audit events in its own database. This stack does not deliver them to a SIEM: RPA Queue's
networks have no route out, on purpose, so it cannot reach a collector, on this computer or elsewhere. The
`RPA_QUEUE_AUDIT_*` settings of [RPA Queue and RPA Control](../../images/control/README.md) are not passed to it here.
With the admin key on, `control audit` shows the audit outbox.

## 10. Remove it

1. Turn off the workflows that use RPA Queue, and delete the RPA Queue credential in n8n. Turn the admin key off, if it
   is on (section 7).
2. Stop RPA Queue and delete its containers:

   ```sh
   docker compose rm --stop --force rpa-queue rpa-queue-db rpa-queue-init
   ```

3. To delete its queues and items for good, delete its volumes:

   ```sh
   docker volume rm n8n-rpa_rpa_queue_db_data n8n-rpa_rpa_queue_tls n8n-rpa_rpa_queue_database n8n-rpa_rpa_queue_ca
   ```

The next `docker compose up -d` starts RPA Queue again, empty, with a new authority. To keep it from starting, put this
file beside `docker-compose.yml` as `docker-compose.override.yml`, which Compose reads with it:

```yaml
services:
  rpa-queue-init: { profiles: [rpa-queue-off] }
  rpa-queue-db: { profiles: [rpa-queue-off] }
  rpa-queue: { profiles: [rpa-queue-off] }
```
