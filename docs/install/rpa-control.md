# RPA Control: install

**For:** the platform operator who runs RPA Control. **What:** the one page for RPA Control's server side with the compose stack, from nothing to a first signed bot, and its upgrade.

RPA Control is the control service: it connects the Windows machines that run desktop bots. The machines dial out to
it, n8n asks it for a free machine of a pool, and the run goes through it, so nothing on the network has to reach a
Windows machine. This page takes you from
nothing to a first desktop run through RPA Control, with the compose stack of this repository: RPA Control and its
database run beside n8n on one Docker host. Work queues are in RPA Queue, which the stack starts without a profile
([RPA Queue: install](rpa-queue.md)). RPA Control has no work queues. Run the shell commands in the repository folder on that host. To run it on
Kubernetes or on Amazon ECS instead, follow [RPA Control on Kubernetes and Amazon ECS](rpa-control-kubernetes.md). The Windows guide
([Through RPA Control](windows.md#through-rpa-control)) covers the machine's side and links back here for the server's.

**One address.** The Windows machines (`-ControlUrl`), RPA Control (the first entry of `RPA_CONTROL_PUBLIC_HOSTS`, which
the stack makes from `RPA_CONTROL_HOST` and `RPA_CONTROL_PORT`) and the RPA Control credential in n8n
(**RPA Control URL**) use the same `https://host[:port]`, for example `https://rpa.example.com`. Write the port only
when it is not 443. There is no `http://` address for the machines or for n8n. On this page, put your own name in place
of `rpa.example.com`.

## 1. What you need

- **Docker with Compose**, and `openssl` 3, on the Docker host. The trial CA below uses `-addext`: check `openssl version`.
- **A DNS name for the Docker host**, such as `rpa.example.com`. The Windows machines must find the Docker host by that
  name, and reach it on TCP port 443: open that port in the host's firewall (or cloud security group). n8n reaches
  the same name inside Docker and needs no DNS record.
- **A certificate for that name**, with its private key, as PEM files: from a public certificate authority or from
  your own. Who must trust it: every Windows machine and n8n. Both trust the public authorities; for your own, you give
  the authority's certificate to the installer (`-ControlCa`, step 8) and to the credential (**CA Certificate**, step 7).
- **A Windows Server 2019 or later machine** with an administrator account ([Windows guide](windows.md#1-before-you-start)).

## 2. The secret files and .env

Get the repository and write the browser token to `.env`, as in the [Quick start](../../README.md#quick-start).
`BROWSER_TOKEN` is the password n8n uses to reach the browser: a random value from `openssl rand`, in a `.env` that
only you can read. The line writes it only when `.env` has none yet:

```sh
git clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa
grep -qs '^BROWSER_TOKEN=.' .env || (umask 077 && echo "BROWSER_TOKEN=$(openssl rand -hex 32)" >> .env && chmod 600 .env)
```

n8n makes its own encryption key on its first start and keeps it in the `n8n_data` volume
([Backup and restore](../reference/backup-and-restore.md)). Set `N8N_ENCRYPTION_KEY` in `.env` before that start only
if you manage the key yourself (`.env.example`).

`./quickstart.sh` writes the same token, and also starts the stack without RPA Control, creates n8n's owner account and
sets up the import form for browser bots ([Quick start](../../README.md#quick-start)). Either way is fine before the
steps below.

RPA Control reads its secrets from files in the folder `control-secrets` (`RPA_CONTROL_SECRETS_DIR` in `.env` names
another). Make the folder and the database password. RPA Control and its database read the same password, each from a
file of its own: `database_password` for RPA Control, `postgres_password` for the database.

```sh
mkdir -m 755 control-secrets
(umask 077 && openssl rand -hex 32 | tr -d '\n' > control-secrets/database_password)
cp control-secrets/database_password control-secrets/postgres_password
```

Copy your certificate (the certificate first, then the authorities' certificates between it and the root) and its key:

```sh
cp <your certificate chain file> control-secrets/tls_cert.pem
cp <your private key file> control-secrets/tls_key.pem
```

No certificate yet? For a trial, make your own certificate authority, outside the repository, and a certificate for
the name with it. Keep `ca.key` to yourself, and use this authority for nothing else:

```sh
mkdir -m 700 ~/rpa-trial-ca
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=RPA trial CA" -addext basicConstraints=critical,CA:TRUE -keyout ~/rpa-trial-ca/ca.key -out ~/rpa-trial-ca/ca.pem
openssl req -newkey rsa:2048 -nodes -subj "/CN=rpa.example.com" -keyout control-secrets/tls_key.pem -out ~/rpa-trial-ca/rpa.csr
printf 'subjectAltName=DNS:rpa.example.com\nextendedKeyUsage=serverAuth\n' > ~/rpa-trial-ca/rpa.ext
openssl x509 -req -in ~/rpa-trial-ca/rpa.csr -CA ~/rpa-trial-ca/ca.pem -CAkey ~/rpa-trial-ca/ca.key -CAcreateserial -days 365 -extfile ~/rpa-trial-ca/rpa.ext -out control-secrets/tls_cert.pem
```

The trial CA and the certificate last 365 days (`-days 365`), and nothing renews them: that is yours to do. A
certificate that the same CA issues needs no change on the machines. A new CA has to be given to every machine that
pinned the old one ([Pinning RPA Control's CA](windows-proxy.md#3-pinning-rpa-controls-ca), which needs a CA that is
valid now) and to the credential's **CA Certificate**.

Make each secret file readable by its owner only. The certificate is not secret, so it stays readable:

```sh
chmod 600 control-secrets/database_password control-secrets/postgres_password control-secrets/tls_key.pem
chmod 644 control-secrets/tls_cert.pem
```

Each secret file belongs to the user of the one container that reads it. RPA Control runs as the image's user `node`,
user id 1000, and reads `database_password` and `tls_key.pem` as that user. Its database runs as the PostgreSQL image's
user `postgres`, user id 70, and reads `postgres_password` as that user. On a Linux host, give each file to that id:

```sh
sudo chown 70 control-secrets/postgres_password
sudo chown 1000 control-secrets/database_password control-secrets/tls_key.pem
```

When your own user id (`id -u`) is 1000, the second line changes nothing. A container that cannot read its file does
not start, and its log says why (step 3). Leave the folder at mode 755: both containers
must be able to open it to reach their files. The files the later steps add (the admin key, the audit key, the metrics
token) are RPA Control's, and get the same mode and owner as `database_password`. As for any server, run this stack on
a host that only its administrators sign in to.

Add the name to `.env`. The two lines after it are optional:

```
RPA_CONTROL_HOST=rpa.example.com
# RPA_CONTROL_PORT=443                  the port the machines dial (default 443)
# RPA_CONTROL_BIND_ADDRESS=192.0.2.10   publish it on this address of the host only (default: every address)
```

## 3. Start it

```sh
docker compose --profile control up --build -d
docker compose ps control control-db
```

After a minute both show `(healthy)`. When one is missing, restarting or `unhealthy`, read why:

```sh
docker compose logs control control-db
```

RPA Control stops at start with one line that names the setting or the file that is wrong, such as
`cannot read RPA_CONTROL_DATABASE_PASSWORD_FILE (EACCES)` for a file it may not read. A missing or unreadable
`postgres_password` shows in the log of `control-db`. If this n8n is new and you did not run `./quickstart.sh`, open
http://localhost:5678 and create n8n's owner account. `./quickstart.sh` creates it with a random password of its own,
in `n8n-owner-login.txt`.

## 4. Turn the admin key on

The admin key lets the `control` commands below make tokens and keys. It always has an end: it is for the time you
work, so a key left behind stops working by itself. Make it:

```sh
(umask 077 && printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > control-secrets/admin_key)
chmod 600 control-secrets/admin_key
```

RPA Control reads it as user id 1000. On a Linux host where `id -u` is not 1000, give the file to that id:
`sudo chown 1000 control-secrets/admin_key`.

Add these two lines to `.env`, with a time a few hours from now, in UTC:

```
RPA_CONTROL_ADMIN_KEY_FILE=/run/secrets/rpa-control/admin_key
RPA_CONTROL_ADMIN_KEY_EXPIRES=2027-01-31T18:00:00Z
```

Then start RPA Control again with the new settings (an `exec` alone still says `The admin key is off`):

```sh
docker compose --profile control up -d
```

RPA Control reads its settings when its container is made. `up -d` makes it again with the new values of `.env`;
`docker compose restart` starts the same container with the old ones. After that time the commands are refused: set a
later time and run `up -d` again.

## 5. Make an enrollment token

A token lets one machine join a pool. Pick a pool name, here `erp`:

```sh
docker compose exec control /opt/rpa-control/entrypoint.sh control token --pool erp
```

It prints one sentence (the pool, the uses and the end of its validity), and the token (`rpa_et_…`) alone on the last
line, once: `… | tail -n 1` keeps the token only. It works for one machine, for 24 hours (`--uses` and `--hours` change that).

To approve each new machine yourself, turn approval on before the machines enroll: add
`RPA_CONTROL_APPROVE_NEW_MACHINES=1` to `.env` and run `docker compose --profile control up -d`. A machine that enrolls
then waits as `pending` (step 9 shows it so) until `control approve <name>` lets it run. `RPA_CONTROL_REQUIRE_POLICY`
and `RPA_CONTROL_TRUSTED_PROXIES` reach RPA Control from `.env` the same way
([Settings](../../images/control/README.md#settings)).

The compose stack passes RPA Control only the names it knows, so a name misspelt in `.env` changes nothing and nothing
says so. Check that approval is on before a machine enrolls:

```sh
docker compose exec control /opt/rpa-control/entrypoint.sh control machines
```

Its last line must read
`New machines wait as pending until an admin approves them (RPA_CONTROL_APPROVE_NEW_MACHINES is 1).` If it says new
machines are active at once, correct the name in `.env` and run `up -d` again.

## 6. Make a client key for n8n

```sh
docker compose exec control /opt/rpa-control/entrypoint.sh control key create --pools erp
```

It prints the key once, as `rpa_ck_…@rpa.example.com`: the key, and the one address it belongs to. n8n sends it to that
address only. Keep it for the next step, and nowhere else.

## 7. The RPA Control credential in n8n

In n8n, **+ → New credential → RPA Control**:

- **RPA Control URL**: `https://rpa.example.com`, the one address.
- **Client Key**: the whole line of step 6, `rpa_ck_…@rpa.example.com`.
- **CA Certificate**: with your own certificate authority, its certificate (`cat ~/rpa-trial-ca/ca.pem` for the trial
  one). Empty with a public one.

Save it: n8n tests it and says `Connection tested successfully`.

Or let the setup command make it. It reads the key from a file where it runs: in this stack, inside n8n's container,
as in the Quick start. Make the key of step 6 straight into that file instead (it is then never shown), copy the
authority's certificate there too, run the setup command, and remove the key file:

```sh
docker compose exec -T control /opt/rpa-control/entrypoint.sh control key create --pools erp | tail -n 1 | docker compose exec -T n8n sh -c 'umask 077 && cat > /tmp/rpa-control.key'
docker compose exec -T n8n sh -c 'cat > /tmp/rpa-ca.pem' < ~/rpa-trial-ca/ca.pem
docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --control https://rpa.example.com --control-key-file /tmp/rpa-control.key --control-ca-file /tmp/rpa-ca.pem --control-pool erp
docker compose exec n8n rm /tmp/rpa-control.key
```

## 8. Install the Windows machine

In an administrator Windows PowerShell on the machine:

1. **The name.** For a trial without a DNS record, point the name at the Docker host's address in the machine's
   hosts file: `Add-Content -Path C:\Windows\System32\drivers\etc\hosts -Value '192.0.2.10 rpa.example.com'`.
2. **Install.** Get `Get-Rpa.ps1` and check it ([Windows guide, section 2](windows.md#2-install)). Save the token of
   step 5 as the one line of `token.txt` beside it (`notepad token.txt`), and copy your authority's certificate
   (`ca.pem`) there as `rpa-ca.cer`, in a folder only administrators can change, such as your Downloads folder (the
   installer refuses one another user can change, such as `C:\Users\Public`). Then:

   ```powershell
   Set-ExecutionPolicy -Scope Process Bypass -Force
   .\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt -ControlCa .\rpa-ca.cer
   Remove-Item .\token.txt
   ```

   `-ControlCa` pins your authority instead of adding it to Windows' trusted root certificates. RPA then accepts RPA
   Control's certificate only from this authority, and Windows itself does not come to trust it. With a certificate
   from a public authority, leave `-ControlCa` out.

Before its first step, the installer connects to RPA Control by that name, with that rule for its certificate. When
the name does not lead there, or the certificate is not for that name or not from that authority, it says
`RPA Control could not be reached at https://rpa.example.com (<the reason>)`, then what to check (for a certificate,
the reason names the cause: `it is not for rpa.example.com`, or that only a certificate from the pinned authority is
accepted), and `Nothing was changed.` Correct that,
save `token.txt` again if it is gone, and run the same line with the `Install-Rpa.ps1` that `Get-Rpa.ps1` started
(`Starting <folder>\Install-Rpa.ps1 ...`) in place of `.\Get-Rpa.ps1`: the package is unpacked already, so
`Get-Rpa.ps1` would stop with `exists already. To install from it, run ...`.

Type `YES` when it asks. The machine enrolls under the computer's name (add `-Name <name>` for another one), and the
install ends with `This machine is enrolled with RPA Control as <name> in pool erp (machine id <id>).` and
`RPA Control's certificate must chain to the CA pinned for this machine (SHA-256 <fingerprint>); the Windows trust store is not used.`
A machine that dials out to RPA Control already enrolls again with the same pin, with a new token (after you
released it, or to move it to another RPA Control):
`& "C:\Program Files\RPA Runner\rpa.cmd" enroll -ControlUrl https://rpa.example.com -ControlCa .\rpa-ca.cer`, which
asks for the token. A machine where n8n connects to RPA directly does not switch in place: remove RPA with
`Uninstall-Rpa.ps1` and install it again with the line above. The rest of the machine's side, and what to do when the enrollment is refused:
[Through RPA Control](windows.md#through-rpa-control).

## 9. See it online

```sh
docker compose exec control /opt/rpa-control/entrypoint.sh control machines
```

Under the header line `NAME  POOL  STATUS  CONNECTION  LAST SEEN`, the machine's line reads
`<name>  erp  active  online  <time>`. The last line says whether new machines wait for approval.

`control pools` shows each pool with its active machines, how many are online and free now, the runs waiting for one
of its machines and how long the longest of them has waited (the console shows the same on its Machines page). A pool
whose runs wait while no machine is free needs more machines.

## 10. Run a bot through it

1. On the Windows machine, allow ERP Demo, the sample app ([Allow ERP Demo](windows.md#7-run-the-sample)).
2. In n8n, import [`erp-demo.workflow.json`](samples/erp-demo.workflow.json) (**⋯ → Import → From File**).
3. On **Export ERP Demo line items**, set **Desktop Connection** to **Through RPA Control**, **Machine or Pool** to
   **A Pool** and **Pool Name** to `erp`, and pick your RPA Control credential.
4. Click **Execute workflow**. The output has `values`, `line-items.csv` and `machine`, the machine that ran it.

The fields: [Run Steps](../reference/operations.md#through-rpa-control). The errors a run can end with:
[Through RPA Control](../reference/errors.md#through-rpa-control).

### A signed bot of your own

The sample above runs unsigned. A bot you import runs only after you approve and sign its steps. This needs the import
form, which the setup command of step 7 makes ([Set up n8n with one command](../guides/desktop-bot.md#2-set-up-n8n-with-one-command)).

1. Open the form's address, which the setup command prints and which ends in `/form/rpa-import` (in this stack,
   http://localhost:5678/form/rpa-import). Upload the bot file, name the steps and submit; then review the steps and
   choose **Approve and sign** ([Import and approve](../guides/desktop-bot.md#4-import-and-approve)). The browser
   downloads `<name>.workflow.json`.
2. In n8n, import that file (**⋯ → Import → From File**). After the setup command of step 7 with `--control-pool erp`,
   its RPA node, the one named after your bot, comes **Through RPA Control** on the pool `erp` with your RPA Control
   credential picked. If you made the credential in n8n instead, set those on that node as in step 3 above, or pick the
   credential on the form's **Import steps** ([Templates](../reference/templates.md#set-it-up-by-hand)).
3. Click **Execute workflow**. If the bot types a password, the last page of the import form says which RPA Secret
   Variables credential to make ([Run it](../guides/desktop-bot.md#5-run-it)).

## 11. Afterwards

- **Turn the admin key off**: remove its two lines from `.env`, run `docker compose --profile control up -d`, and
  `rm -f control-secrets/admin_key`. Step 4 turns it on again.
- **A machine you no longer trust**: `control revoke <name>` refuses it and its key from now on.
- **A machine you reinstall**: `control release <name>` frees its name, so it can enroll again with a token of the
  same pool.
- **A client key that leaked**: `control key list` shows the ids, `control key revoke <id>` turns that key off at once.
  Make a new one (step 6) and paste it into the credential.
- **A new value for a client key, with no downtime**: `control key rotate <id>` prints a second value; paste it into
  the credential; once `control key list` shows 0 open connections for the old value, end it with the command
  `key rotate` printed (`control key revoke <id> --value <value id>`). The new value keeps the key's expiry unless you
  give `--expires`. The steps:
  [Changing a client key](../../images/control/README.md#changing-a-client-key-with-no-downtime).
- **A key for a tool that powers machines on and off**: `control key create --read-only --pools erp` makes a read-only
  key. It reads the machines and the capacity of its pools (`GET /v1/machines` and `GET /v1/pools`) and nothing else:
  it opens no run and reaches no queue. Give it to that tool, not to n8n: the RPA Control credential's test fails with
  it and says which key the credential needs. The answer:
  [Pool capacity](../reference/rpa-control-protocol.md#pool-capacity).
- **A new certificate**: remove the old files (`rm -f control-secrets/tls_cert.pem control-secrets/tls_key.pem`), copy
  the new ones in their place, give them the modes and the owner of step 2, then `docker compose restart control`. RPA Control
  reads them at start only. Once the certificate has expired, `docker compose ps control` shows `unhealthy`: the
  health check validates it, as the machines and n8n do. A machine pinned in step 8 refuses a certificate from another
  authority until it is given that authority with `rpa set-route -ControlCa`
  ([Changing the route](windows-proxy.md#6-changing-the-route)).
- **Send the audit log to your SIEM**: RPA Control records every run (which client key ran which bot on which
  machine), every enrollment and every change an admin makes. Without more settings these events stay in its database.
  To deliver them, make the key that signs each delivery, and give your collector the same key:

  ```sh
  (umask 077 && openssl rand -hex 32 > control-secrets/audit_hmac_key)
  chmod 600 control-secrets/audit_hmac_key
  ```

  On a Linux host where `id -u` is not 1000, give it to RPA Control's user: `sudo chown 1000 control-secrets/audit_hmac_key`.

  Then set one line in `.env`, your collector's `https://` address, and run `docker compose --profile control up -d`:

  ```
  RPA_CONTROL_AUDIT_URL=https://siem.example.com/rpa-audit
  ```

  RPA Control reads the key from `control-secrets/audit_hmac_key`; without that file it does not start, and
  `docker compose logs control` names the file to make. A collector whose certificate a private CA issued: copy that
  CA's certificate to `control-secrets/audit_ca.pem` and `chmod 644` it, as it is not secret. It is read when it is
  there. A collector on the Docker host itself is `https://host.docker.internal:<port>/…` from RPA Control, and its
  certificate must name `host.docker.internal`. A collector that wants a token of its own takes the `Authorization`
  value from a file in `control-secrets/` named by `RPA_CONTROL_AUDIT_AUTHORIZATION_FILE=/run/secrets/rpa-control/<file>`.
  Give that file the mode and the owner of the key.
  `RPA_CONTROL_AUDIT_HMAC_KEY_FILE` and `RPA_CONTROL_AUDIT_CA_FILE`, set the same way, name other files for the key
  and the CA.

  `up -d` replaces the running RPA Control even when a setting is wrong, and the new one does not start: no machine and
  no run gets through until you fix the setting (the log says which) and run `docker compose --profile control up -d`
  again. `control audit` shows the backlog and the last delivery error. The events, their fields and how to check
  their signature: [Audit events](../reference/audit-events.md).
- **Sign administrators in with your identity provider**: the console, with single sign-on and the roles admin,
  operator and viewer, comes with the Helm chart ([The RPA Control console with single sign-on](rpa-control-console.md)).
  The compose stack of this page does not offer it, and the Amazon ECS module has no console settings.
- **A workflow that still reaches a machine directly**: [Moving from a direct runner](../reference/operations.md#moving-from-a-direct-runner)
  switches its nodes to RPA Control, and the List Machines operation ([operations](../reference/operations.md#list-machines)) lists
  the machines a client key sees.
- **Two replicas**: this stack runs one RPA Control, on purpose. It serves the one address from the Docker host's port
  443, so a second container on the same host would not outlive the host. For two replicas, where the other takes the lead
  when one dies or is upgraded, run RPA Control with the chart or the ECS module:
  [Two replicas](rpa-control-kubernetes.md#8-two-replicas).
- **A machine that does not answer**: RPA Control counts each time a machine did not open its data channel for a run,
  in `rpa_control_data_channel_open_timeouts_total`, and logs `machine did not open its data channel`. `/metrics`
  asks for a metrics token, and without one it refuses every request. Make the token once, name it in `.env` and
  start again. On a Linux host where `id -u` is not 1000, run `sudo chown 1000 control-secrets/metrics_token` after
  the `chmod`:

  ```sh
  (umask 077 && printf 'rpa_mt_%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" > control-secrets/metrics_token)
  chmod 600 control-secrets/metrics_token
  echo 'RPA_CONTROL_METRICS_TOKEN_FILE=/run/secrets/rpa-control/metrics_token' >> .env
  docker compose --profile control up -d
  ```

  Then read the count with the token, in the container:
  `docker compose exec control node -e "const t = require('fs').readFileSync(process.env.RPA_CONTROL_METRICS_TOKEN_FILE, 'utf8').split('\n')[0]; fetch('http://127.0.0.1:8081/metrics', { headers: { authorization: 'Bearer ' + t } }).then((r) => r.text()).then(console.log)"`.
  To alert on it: [Monitoring](../reference/monitoring.md#rpacontroldatachannelnotopened).
- **Back up and restore**: what to keep of RPA Control's database, its secret files and the machines, and what to do after a restore: [Backup and restore](../reference/backup-and-restore.md).

Each command runs as in step 5: `docker compose exec control /opt/rpa-control/entrypoint.sh control <command>`.

## 12. Upgrade

Back up the database first. In this stack the backup is the way back to the earlier release: an earlier RPA Control
does not start on a database a later one migrated.

```sh
docker compose exec -T control-db pg_dump -U rpa_control -d rpa_control --format=custom > rpa_control.dump
```

Then get the new release and make RPA Control again, with its profile:

```sh
git pull
docker compose --profile control up -d --build
```

Name the profile every time: `up` without it leaves the running RPA Control on its old image. RPA Control applies the
new release's schema to its database when it starts (`migrate-and-serve`), then serves. When it does not start,
`docker compose logs control` says why.
