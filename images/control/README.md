# RPA Queue and RPA Control

**For:** the platform operator and the contributor who work with the RPA Queue and RPA Control images. **What:** their settings, secret files, metrics, commands and how two replicas fail over.

One code base, two images. **RPA Queue** holds the work queues for browser and Windows bots. **RPA Control** holds
machine enrollment, pools and the Windows machines. Each keeps an audit outbox. This package holds their Postgres
schema (`migrations/`), the migration runner (`src/db.mjs`) and the service process (`src/server.mjs`): two listeners
with `/healthz` and `/metrics` (each behind a token of its own), enrollment, the machine leg, the worker leg (n8n's runs on a machine or a pool), the
work queues and the admin API. To install RPA Control with the compose stack and run a first bot through it:
[RPA Control: install](../../docs/install/rpa-control.md).

## Two images

```sh
docker build --target queue -t rpa-queue images/control
docker build -t rpa-control images/control        # --target control, the default
```

| | RPA Queue | RPA Control |
|---|---|---|
| Runs | the work queues, the review list, the audit intake | the machine side (enrollment, machines, pools, the worker leg), the audit intake |
| Settings | `RPA_QUEUE_*` | `RPA_CONTROL_*` |
| Files | `/opt/rpa-queue`, `/var/lib/rpa-queue/{tls,database,ca}` | `/opt/rpa-control`, `/var/lib/rpa-control/{tls,database,ca}` |
| Metrics | `rpa_queue_*` (`rpa_queue_items`, `rpa_queue_leader`) | `rpa_control_*` |
| Audit `source` | `rpa-queue` | `rpa-control` |
| `init` default host | `rpa-queue` | `rpa-control` |

The role is fixed in the image. Each target writes the file `role` (`queue` or `control`) next to `src/`, owned by
root with mode 0444, in a folder the service's user cannot write. `src/role.mjs` reads it once at start. No setting,
command-line flag or database value can switch it. Without the file (a checkout of this folder, the tests) the role is
RPA Control. The commands are the same in both: `serve`, `migrate`, `migrate-and-serve`, `control <command>`, `init`
and `queue-key`.

RPA Queue reads `RPA_QUEUE_` names only and refuses a name with RPA Control's prefix at start, in one sentence that
names the setting to use (`RPA_CONTROL_PUBLIC_HOSTS has the prefix of RPA Control's settings, and this is RPA Queue,
which reads RPA_QUEUE_ names only: set RPA_QUEUE_PUBLIC_HOSTS instead`). RPA Control refuses `RPA_QUEUE_` names the
same way. There is no alias. The settings are those of the table under [Settings](#settings) with the image's
prefix. RPA Queue has no `REQUIRE_POLICY` and no `APPROVE_NEW_MACHINES`, which belong to the machine side, and three
settings of its own ([Following a pool's machines](#following-a-pools-machines)), which RPA Control refuses.
RPA Control refuses to start with `RPA_CONTROL_MACHINES` set, whatever its value: it is not a setting, RPA
Control always runs its machine side, and work queues without machines are the RPA Queue image.

A database belongs to one of the two: the first image to migrate an empty database records itself as its owner, in a
`settings` row a trigger keeps from being changed or deleted (`0016_service_owner.sql`), and `migrate`, the service
and `queue-key` of the other image refuse it before anything else with `the database belongs to RPA Control, and this
is RPA Queue: RPA Queue and RPA Control each need a database of their own` (or the other way round). A database of an
earlier release, with migrations applied and no owner row, is not upgraded: both images refuse it the same way, with
`the database is from an earlier release that this one does not upgrade: start RPA Control on an empty database` (RPA
Queue names itself).

**What RPA Queue refuses:** every path and command of the machine side ([Machine side off](#machine-side-off)).

**What RPA Control refuses:** every path and command of the work queues, the mirror image of RPA Queue. Its service
listener has no queue, item or review route: `POST /v1/queues/…`, `POST /v1/items/…` and `GET /v1/review` get exactly
the answer of a path that never existed (`404` `not_found`), and RPA Control reads nothing of the request and looks no
key up. Its admin API keeps the routes of the queues behind the admin key (`/v1/admin/queues`, `/v1/admin/items/…`,
`/v1/admin/feeds`) and answers them `409` `queues_off` with the sentence `RPA Control connects Windows machines only,
so it has no work queues: those are in RPA Queue.` `control queue create`, `control feeds`, `control items`, `control
item resolve`, `control item cancel`, `control key create --queues` (and a `queues` list in `POST /v1/admin/client-keys`) get `409` `queues_off` too, and
`entrypoint.sh queue-key` prints the sentence and exits 2 before it reads a setting. A client key of RPA Control names
pools, or is an audit key or a read-only key. Its console has no Queues page and no Queues field or column on Client
keys, and its `/metrics` has no work queue series. Nothing of the work queues runs in the background: no long poll and
no sweeper.

## Running the service

```sh
node --disable-sigusr1 src/server.mjs
```

RPA Control needs Node 22.20 or later (`engines` in `package.json`): the first Node 22 whose OpenSSL (3.5) has the
hybrid post-quantum key exchange of TLS 1.3 ([Post-quantum key exchange](#post-quantum-key-exchange)). The image has
it. `--disable-sigusr1` keeps `SIGUSR1` from opening the Node inspector, which would let anything that can signal the
process run code in it; `npm start` passes it. A Node older than 22.14 stops at once with "bad option", before any log
line; one from 22.14 to 22.19 starts and logs at error level that no TLS connection is post-quantum.

At start it reads its settings, checks the database schema as the runtime role (it never migrates: run the migration
step first, see below) and opens two listeners:

- the **service listener** (machines and n8n workers; network rules: those subnets only), which serves HTTPS and WSS
  itself when `RPA_CONTROL_TLS_CERT_FILE` and `RPA_CONTROL_TLS_KEY_FILE` are set (see [TLS and the one address](#tls-and-the-one-address)), and
  plain HTTP for a TLS proxy or load balancer in front otherwise, and
- the **admin listener** (console, admin API and `/metrics`), on another port. It listens on `127.0.0.1` unless
  `RPA_CONTROL_ADMIN_LISTEN` names another address. With the two TLS files set and an address that is not the
  loopback, it serves HTTPS with the same certificate ([TLS on the admin listener](#tls-on-the-admin-listener)).
  Every path there needs a credential: the admin key, a console
  session, the metrics token or the health token. The labels of `/metrics` carry queue and pool names. When you open it to the network (to scrape metrics, or for the console), your network rules must keep n8n,
  its workers and everything else that is not an administrator or the metrics scraper off that port: n8n runs user
  code (Code nodes) and shares the network with the service.

Each listener serves only its own paths: an admin path is `404` on the service listener and the reverse. `GET /healthz`
is on both, and answers only with the health token (below): `200 {"status":"ok"}` while the process runs and has a
database connection, `503 {"status":"unavailable"}` with `Retry-After: 5` otherwise (and while it shuts down). It is
true on every replica, leader or not. The check has a database connection of its own, which the service's work never
takes, so a replica whose pool is busy is still healthy. Every answer of both listeners carries
`Cache-Control: no-store`, so no cache in between serves one client's answer to another.

**The health token.** At every start the process makes a new health token (`rpa_ht_` and 32 random bytes in
base64url). It writes the token to the file `RPA_CONTROL_HEALTH_TOKEN_FILE` names before its listeners take a
connection. The default is `/tmp/rpa-control/health-token`, and `/tmp/rpa-queue/health-token` in RPA Queue. The
folder is made with mode 0700 and the file with mode 0600, for the service's user alone. The file is written under a
temporary name and renamed into place. A folder that is already there must belong to the service's user, and no one
else may enter it. Otherwise the start stops with one line that names the setting. A clean stop removes the file.
Nobody sets or stores this token, and it lives as long as the process.

`/healthz` needs `Authorization: Bearer <health token>`. The health token opens `/healthz` and nothing else, and no
other credential opens `/healthz`. Without it, or with a wrong one, every caller gets the same answer, whatever the
state of the service (its database, its stop, its leadership):

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer
Content-Type: application/json

{"error":"unauthorized","message":"RPA Control answers /healthz only with its health token: Authorization: Bearer rpa_ht_…, which its health command reads from the file RPA_CONTROL_HEALTH_TOKEN_FILE names."}
```

RPA Queue names itself and `RPA_QUEUE_HEALTH_TOKEN_FILE`. A refused call writes no audit event. The service logs at
most one line a minute for each of `/healthz` and `/metrics`, with the number of calls it refused since the last line.

**The health command.** `node /opt/rpa-control/healthcheck.mjs` (`/opt/rpa-queue/…` in RPA Queue) is the image's
`HEALTHCHECK`. It reads the health token file (the same setting, the same default) and asks `/healthz` on the service
listener at the container's loopback with the token. It never prints the token. It exits `0` on `200` and `1` on
anything else. While the file is not there (the service has not written it yet, or has stopped), it exits `1` at once
without a request, and writes one line on stderr:

```
healthcheck.mjs: no health token yet (the service writes it at start): the file RPA_CONTROL_HEALTH_TOKEN_FILE names cannot be read (ENOENT)
```

A file that holds no health token, and a token that the running service refuses (`401`), also exit `1` with one line
on stderr that names the setting. Over HTTPS (when `RPA_CONTROL_TLS_CERT_FILE` is set) it validates the certificate.
The file is its only trust anchor (no CA has to be in a trust store), and the name is checked against the first of
`RPA_CONTROL_PUBLIC_HOSTS`. So the token goes to no other server. Without a first public host, or with a certificate
file it cannot read, it exits `1` at once with one line that names the setting. With `--admin-listener` it asks the
admin listener in the same way: over HTTPS when that listener serves TLS, plain HTTP when it is on the loopback.

**On Kubernetes**, the liveness and readiness probes run the health command (`exec`), on the service listener or,
with `--admin-listener`, on the admin listener. An HTTP probe of the kubelet sends no token and gets `401`. A load
balancer in front checks TCP. Where it can only check HTTP, it asks `GET /healthz` and expects `401`, which says that
the process answers.

**Scraping `/metrics`.** Set `RPA_CONTROL_METRICS_TOKEN_FILE` to a file that holds a metrics token, and give the
scraper the same token as a bearer token ([Metrics](#metrics)). Set `RPA_CONTROL_ADMIN_LISTEN` to the pod's address
(`$(POD_IP):8081` from the downward API, or `8081` for every address). Add a NetworkPolicy that admits only the
metrics scraper to that port. With the TLS files set the admin listener then serves HTTPS, and the scraper checks the
certificate ([TLS on the admin listener](#tls-on-the-admin-listener)).

A setting that is missing or wrong, a database that does not answer, or a schema that does not match the build stops
the service at start with one log line and exit code 1.

**Signals.** `SIGTERM`, `SIGINT` and `SIGHUP` stop it, in this order: `/healthz` fails at once; the lease is given
up ([Two replicas](#two-replicas)); the listeners stop
taking connections and requests in progress get 5 seconds, then the HTTP connections left are closed; the long-lived
connections (WebSockets) are closed by their parts, each part within 5 seconds; whatever is still open after 1 more
second is cut; the database connections are closed (5 seconds at most); it exits 0. A second signal during the stop exits at
once with code 1, and a stop that has not finished after 20 seconds exits with code 1. A stop signal that arrives
while the service starts stops it as soon as it has started. `SIGUSR1` does nothing.

**Request limits.** Each listener closes a connection whose request head has not arrived within 10 s, whose request has
not arrived within 30 s, or that stays idle between requests for 5 s (checked every second). A request head is at most
16 KiB and 100 header fields (more: `431`). The body of an enrollment (`POST /v1/enroll`, the one request made before
the caller has any identity) is read up to 16 KiB (more: `413` `too_large`). A refusal before the body is read (`404`,
`405`, `413`, `431`) closes the connection. The service listener holds at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` connections; past that, a new
connection is closed at once. Within that limit, machines hold at most three quarters of the connections (6,144 of the
default 8,192), so that runs always have room: the next machine is refused with `429` `too_many_connections` and
`Retry-After: 1`, and connects when one leaves. The last 64 connections (an eighth of the setting when that is less)
are kept for short requests such as `/healthz`, an add or a complete, so that the health checks of the chart, the load
balancer and compose are answered on a busy service: while the other connections are in use, a new WebSocket upgrade
(a machine, a worker's connect, a data channel) is refused with `429` `too_many_connections` and `Retry-After: 1`, and
a work queue claim that finds no item is answered `429` `rate_limited` at once instead of waiting. To see how close a
replica is to the limit, watch `rpa_control_service_connections` against `RPA_CONTROL_SERVICE_MAX_CONNECTIONS`, and
`rpa_control_machines_connected` against three quarters of it ([Metrics](#metrics)). Limits per client address are
part of the machine leg.

**Database time limits.** Connecting (or waiting for a free pooled connection): 5 s. One query: 15 s, after which the
connection is closed rather than reused (the health check uses 2 s, the metrics read 3 s). TCP keep-alive probes a
silent connection after 10 s. The start-up schema check: 20 s. Closing the pool at shutdown: 5 s. A server-side
`statement_timeout` is set with `SET LOCAL` inside the transactions that could run long, because a pooler in
transaction mode refuses it as a connection setting. To bound every statement of the service on the server too, set it
on the runtime role: `ALTER ROLE rpa_control_app SET statement_timeout = '30s'` (and
`SET idle_in_transaction_session_timeout = '60s'`).

### Settings

Secrets are read from files only (`*_FILE`, for example a mounted Kubernetes or Docker secret). A secret in the
environment is refused at start: any `RPA_CONTROL_` name ending in `_KEY`, `_TOKEN`, `_PASSWORD`, `_PASSWD`, `_SECRET`,
`_CREDENTIAL` or `_CREDENTIALS` (use the `_FILE` form), a database URL with a password in it, and `PGPASSWORD`. A
secret file must be a regular file (not a directory, pipe or device) of at most 8 KiB, holding one line of UTF-8 text. The admin key file and the metrics token file hold one or two lines, and the TLS key is PEM.

An `RPA_CONTROL_` name that is not a setting is refused at start when it is close to one (the same after removing
underscores, case and a plural ending, or at most two letters away: `RPA_CONTROL_REQUIRE_POLICIES`), and the message
names the setting meant, so a misspelt switch that reaches RPA Control cannot quietly leave its default in place. Any
other unknown name is logged at error level and ignored, so the previous release still starts with the next release's
settings during a rollback. The check applies to every name in RPA Control's environment. The compose stack
(`docker-compose.yml`) passes RPA Control only the names it lists, never the rest of `.env` (other services' secrets are
in it), so a name misspelt in `.env` never reaches RPA Control and nothing refuses it. After a change of `.env`, check
the start-up line `started`, which names the image's `role` (`queue` or `control`) and, in RPA Control, the switches in
force (`requirePolicy`, `approveNewMachines`), or the last line of `control machines`, which says whether new machines
wait for approval.

| Setting | Meaning | Default |
|---|---|---|
| `RPA_CONTROL_PUBLIC_HOSTS` | The host names machines dial, comma-separated, lowercase, each with an optional `:port` (`rpa.example.com,rpa.example.com:8443`; `:443` is the same as none); at most 32. Machines' signed texts name one of them, and RPA Control checks them against this list, never against the request's `Host`. The first one is the address client keys are bound to. | required |
| `RPA_CONTROL_DATABASE_URL_FILE` | A file holding the `postgres://` URL of the runtime role, password included. | one of these two is required |
| `RPA_CONTROL_DATABASE_URL` | The `postgres://` URL without a password (refused with one). | |
| `RPA_CONTROL_DATABASE_PASSWORD_FILE` | A file holding the password, for a URL that has none. | none |
| `RPA_CONTROL_DATABASE_POOL_MAX` | Database connections of the pool the service's work uses, at most, 1 to 100. A replica opens two more: one for the lease ([Two replicas](#two-replicas)) and one for `/healthz`. | `10` |
| `RPA_CONTROL_ALLOW_NEWER_SCHEMA` | `1`: start on a database migrated by the next release (a rollback by one release; see Migrations). | `0` |
| `RPA_CONTROL_SERVICE_LISTEN` | `[host:]port` of the service listener (an IPv6 host in brackets). | `8080`, every address |
| `RPA_CONTROL_TLS_CERT_FILE` | A file holding the service listener's certificate chain in PEM, the server's own certificate first (64 KiB at most). With `RPA_CONTROL_TLS_KEY_FILE` the service listener serves HTTPS and WSS itself. | none: plain HTTP |
| `RPA_CONTROL_TLS_KEY_FILE` | A file holding that certificate's private key in PEM, unencrypted: a secret file like the others. Set both or neither. | none |
| `RPA_CONTROL_TLS_POST_QUANTUM` | `prefer` or `require` ([Post-quantum key exchange](#post-quantum-key-exchange)). `prefer`: Node's own key exchange groups, the hybrid post-quantum `X25519MLKEM768` first when the client has it, a classical group otherwise. `require`: the service listener accepts only TLS 1.3 with a hybrid ML-KEM key exchange (`X25519MLKEM768`, `SecP256r1MLKEM768` or `SecP384r1MLKEM1024`) and refuses every other client. `require` needs the two TLS files above. | `prefer` |
| `RPA_CONTROL_SERVICE_MAX_CONNECTIONS` | Connections the service listener holds at most, 64 to 65536. Machines take at most three quarters of them, and the last 64 are kept for short requests (Request limits, under [Running the service](#running-the-service)). Size it as the larger of machines / 0.75 and machines + 2 x runs at once + connects and claims waiting + 64. | `8192` |
| `RPA_CONTROL_ADMIN_LISTEN` | `[host:]port` of the admin listener; must be another port. A port alone means every address. With the two TLS files and an address that is not the loopback, the admin listener serves HTTPS ([TLS on the admin listener](#tls-on-the-admin-listener)). | `127.0.0.1:8081` |
| `RPA_CONTROL_TRUSTED_PROXIES` | Addresses or CIDR ranges of the proxies in front of the service. When a connection comes from one, the per-address limits count the client address it reports in `X-Forwarded-For` (the nearest one no trusted proxy added); otherwise they count the connection's address. IPv6 addresses count by their /64. Refused: an IPv4 range wider than /8, an IPv6 range wider than /16, an IPv4-mapped IPv6 address or range (`::ffff:…`: write the IPv4 form), and an IPv6 range that holds the IPv4-mapped addresses (such as `::/16`, which would match every IPv4 client). | none |
| `RPA_CONTROL_REQUIRE_POLICY` | `1`: refuse a worker that sends no policy hash (`X-RPA-Policy-Hash`). Only presence is checked: the hash is declared by the worker, not verified. | `0` |
| `RPA_CONTROL_APPROVE_NEW_MACHINES` | `1`: a newly enrolled machine, and a machine that moves to a new key, is `pending` until an admin approves it. With `0` a machine with a valid token joins at once (every enrollment is still an audit event with an alert). | `0` |
| `RPA_CONTROL_ADMIN_KEY_FILE` | A file holding the break-glass admin key for the admin API (`rpa_ak_` and 32 random bytes in base64url), or two keys on two lines while the key is changed ([Changing the admin key](#changing-the-admin-key)). Without it the admin key is off. | none |
| `RPA_CONTROL_ADMIN_KEY_EXPIRES` | When the admin key stops working, an RFC 3339 time with a time zone (`2027-01-31T00:00:00Z`). Required with `RPA_CONTROL_ADMIN_KEY_FILE`. | none |
| `RPA_CONTROL_METRICS_TOKEN_FILE` | A file holding the metrics token that opens `/metrics` (`rpa_mt_` and at least 43 base64url characters), or two tokens on two lines while the token is changed ([Metrics](#metrics)). The token has no expiry. | none: every call to `/metrics` is refused |
| `RPA_CONTROL_HEALTH_TOKEN_FILE` | Where the service writes its health token at every start, an absolute path. The health command reads the same setting ([Running the service](#running-the-service)). | `/tmp/rpa-control/health-token` (RPA Queue: `/tmp/rpa-queue/health-token`) |
| `RPA_CONTROL_AUDIT_URL` | The `https://` address audit events are delivered to, as signed JSON lines ([Audit delivery](#audit-delivery)). Refused with a user name, a password or a query: an address that holds a secret goes in a file. | none: events are stored, not delivered |
| `RPA_CONTROL_AUDIT_URL_FILE` | A file holding that address, for one with a secret in its path or query. Set this or `RPA_CONTROL_AUDIT_URL`. | none |
| `RPA_CONTROL_AUDIT_HMAC_KEY_FILE` | A file holding the key of the `X-RPA-Signature` HMAC, at least 32 characters (`openssl rand -hex 32`). Required with an audit address. | none |
| `RPA_CONTROL_AUDIT_AUTHORIZATION_FILE` | A file holding the value of an `Authorization` header sent with every delivery, such as `Splunk <token>` or `Bearer <token>`. | none |
| `RPA_CONTROL_AUDIT_CA_FILE` | A file holding PEM CA certificates the audit address's certificate may chain to, besides the public CAs (a company CA). | none |
| `RPA_CONTROL_AUDIT_RETENTION_DAYS` | Days a delivered audit event stays in the outbox before it is deleted, 1 to 3650. An event that was not delivered is never deleted. | `30` |
| `RPA_CONTROL_OIDC_ISSUER` | The identity provider's issuer, an `https://` address exactly as its discovery document gives `issuer` (Entra ID: `https://login.microsoftonline.com/<tenant id>/v2.0`). With the next three it turns the [console](#console) on. | none: no console |
| `RPA_CONTROL_OIDC_CLIENT_ID` | The console's client (application) id at the identity provider. Required with the issuer. | none |
| `RPA_CONTROL_OIDC_CLIENT_SECRET_FILE` | A file holding that client's secret. Required with the issuer. | none |
| `RPA_CONTROL_CONSOLE_URL` | The address admins open the console at, `https://host[:port]` without a path: your TLS proxy in front of the admin listener. `<this>/console/callback` is the redirect URI to register. Required with the issuer. | none |
| `RPA_CONTROL_OIDC_ROLES_CLAIM` | The ID token claim that holds the user's roles. | `roles` |
| `RPA_CONTROL_OIDC_ROLE_MAP` | Which claim values give which role: `role=value` pairs, comma-separated (`admin=<group id>,viewer=<group id>`); a role may be named more than once. | the values `admin`, `operator`, `viewer` |
| `RPA_CONTROL_OIDC_CA_FILE` | A file holding PEM CA certificates the identity provider's certificate may chain to, besides the public CAs. | none |

Switches take `1` or `0`; anything else is refused.

RPA Queue has three settings of its own, to follow the machines of the Windows pools its queues feed
([Following a pool's machines](#following-a-pools-machines)). RPA Control refuses them, as it refuses every `RPA_QUEUE_`
name.

| Setting | Meaning | Default |
|---|---|---|
| `RPA_QUEUE_CONTROL_URL` | RPA Control's address, `https://host[:port]` with no path, query or user name, the address its client keys are bound to. With it, RPA Queue reads how many machines of each pool are online and free. | none: a pool has its limit alone |
| `RPA_QUEUE_CONTROL_KEY_FILE` | A file holding a read-only client key of RPA Control for the pools the queues feed, as `control key create --read-only --pools <a,b>` printed it: `rpa_ck_…@<host>`. The address after the `@` must be the one of `RPA_QUEUE_CONTROL_URL`, so the key goes only to the RPA Control it was made for. Required with the address. A secret file like the others: `RPA_QUEUE_CONTROL_KEY` in the environment is refused. | none |
| `RPA_QUEUE_CONTROL_CA_FILE` | A file holding the PEM CA certificate RPA Control's certificate chains to, when it comes from a private authority (the `ca.pem` of RPA Control's `init`). It is then the only certificate trusted for RPA Control. | none: the public CAs |

`RPA_CONTROL_TRUSTED_PROXIES` lists only the proxies' own addresses (the ingress controller's or load balancer's),
never a pod, node or office network: every peer in a listed range can state its own client address in
`X-Forwarded-For` and so choose the address the per-address limits count it under. With a pod network listed, any pod,
an n8n worker running a Code node included, could step around those limits.

Names such as `RPA_CONTROL_ADMIN_PORT`, `RPA_CONTROL_SERVICE_PORT`, `RPA_CONTROL_SERVICE_HOST` or `RPA_CONTROL_PORT`
are what Kubernetes injects for a Service named `rpa-control`, `rpa-control-admin` or `rpa-control-service`; they are
ignored and do not change where RPA Control listens. Both images ignore these names for both prefixes, so a Service
named `rpa-queue` next to RPA Control, or `rpa-control` next to RPA Queue, refuses nothing. The listen settings are `RPA_CONTROL_SERVICE_LISTEN` and
`RPA_CONTROL_ADMIN_LISTEN`. (In the Compose stack, `RPA_CONTROL_HOST` and `RPA_CONTROL_PORT` are settings of
its `.env` file, which the stack turns into these; they are not passed to RPA Control.)

### TLS and the one address

RPA Control has one address: `https://host[:port]`, the port only when it is not 443. The machines' `-ControlUrl`, the
first entry of `RPA_CONTROL_PUBLIC_HOSTS` and the URL of the RPA Control credential in n8n are that same address, and the
client keys RPA Control hands out are bound to it. There is no plain-HTTP address for machines or for n8n: they connect
over `https://` and `wss://` only, and both must trust the certificate: a public CA's already, a private CA's through the
installer's `-ControlCa` on the Windows machine (it pins that CA, outside Windows' trusted root certificates) and the
**CA Certificate** field of the credential.

TLS is served one of two ways:

- **By RPA Control itself**: set `RPA_CONTROL_TLS_CERT_FILE` and `RPA_CONTROL_TLS_KEY_FILE`. The service listener then
  serves HTTPS and WSS (TLS 1.2 or later, Node's default cipher suites and key exchange groups, which put the hybrid
  post-quantum `X25519MLKEM768` first; with `RPA_CONTROL_TLS_POST_QUANTUM=require`, TLS 1.3 with a hybrid ML-KEM group
  only; a handshake that has not finished within 10 s is dropped). The admin listener serves HTTPS with the same files
  when it is not on the loopback ([TLS on the admin listener](#tls-on-the-admin-listener)). The files are read once,
  at start: restart RPA Control after renewing the certificate. Once the certificate has expired the container shows unhealthy, because the image's
  health check validates it (and so do the machines and n8n). Start fails with one line when one of the two is set without the other, a file
  cannot be read or holds no PEM certificate or key, the key is encrypted, or the key is not the first certificate's.
  A host of `RPA_CONTROL_PUBLIC_HOSTS` the certificate does not name is logged at error level at start (machines and n8n
  would refuse the connection). The Compose stack's `control` profile works this way: `RPA_CONTROL_HOST`, optionally
  `RPA_CONTROL_PORT`, and `tls_cert.pem` and `tls_key.pem` in the secrets folder (`.env.example`). The image can also
  make both files, with a private CA for n8n to trust ([First-run files: `init`](#first-run-files-init)).
- **By a TLS proxy or load balancer in front**: leave both unset; the service listener serves plain HTTP to the proxy,
  and `RPA_CONTROL_PUBLIC_HOSTS` is the proxy's host and port, not the listener's. List the proxy's own addresses in
  `RPA_CONTROL_TRUSTED_PROXIES`. Keep the plain listener on a network only the proxy reaches.

### TLS on the admin listener

The admin listener carries the admin key, the console's session cookie and the metrics token. So when RPA Control has
a certificate (`RPA_CONTROL_TLS_CERT_FILE` and `RPA_CONTROL_TLS_KEY_FILE`) and `RPA_CONTROL_ADMIN_LISTEN` is not on the
loopback, the admin listener serves HTTPS with the same certificate and key. The loopback is `127.0.0.0/8`, `::1` and
`localhost`. A port alone (every address), `0.0.0.0`, any other address and any other host name are not. On the
loopback it stays plain HTTP: nothing there crosses a network. No setting turns this on or off, and the start line
says which it is (`adminTls`). Without the two TLS files (TLS ends at a proxy in front) the admin listener is plain
HTTP on every address, and what it carries crosses the network between the proxy and RPA Control in clear
([Security](../../docs/reference/security.md#what-crosses-a-network-in-clear)).

The admin listener always uses the default TLS options: TLS 1.2 or later and Node's own key exchange groups.
`RPA_CONTROL_TLS_POST_QUANTUM=require` holds for the service listener only, so that a metrics scraper, an ingress
controller and the health command connect in every mode.

The clients inside the container connect to the address they always used and check the certificate the same way.
The file of `RPA_CONTROL_TLS_CERT_FILE` is their only trust anchor, and the name is checked against the first host of
`RPA_CONTROL_PUBLIC_HOSTS`, not the address they connect to (the certificates `init` makes name host names only, never
an IP address). Without a first public host they refuse before they connect. These clients are the health command with
`--admin-listener`, the `control` commands, and the hop from a replica that does not lead to the leader
([Two replicas](#two-replicas)). A client outside the container, such as a metrics scraper or an ingress controller,
must trust the certificate's CA and check that same name. `npx n8n-nodes-rpa control` takes `--ca-file` and
`--tls-name` for this when it goes through a port forward to `127.0.0.1`.

A plain HTTP request to an admin listener that serves TLS gets no HTTP answer: the TLS handshake fails and the
connection ends.

### Post-quantum key exchange

A hybrid ML-KEM key exchange (`X25519MLKEM768`, `SecP256r1MLKEM768`, `SecP384r1MLKEM1024`) combines ML-KEM with a
classical key exchange, so traffic recorded today cannot be decrypted later with a quantum computer. It exists in TLS
1.3 only. Node's OpenSSL has it from Node 22.20 (24.5 on Node 24).

- **`prefer`** (the default) changes nothing in what the listener accepts: Node's own groups, `X25519MLKEM768` first,
  so a client that has it gets it and any other client gets a classical group. On a runtime without the hybrid groups
  RPA Control still starts and logs at error level that no TLS connection is post-quantum.
- **`require`** makes the service listener accept TLS 1.3 with one of the three hybrid groups only, and refuse every
  other client in the TLS handshake. At start RPA Control logs one line that says so. It refuses to start without
  `RPA_CONTROL_TLS_CERT_FILE` and `RPA_CONTROL_TLS_KEY_FILE` (with a proxy in front, the proxy's settings decide the key
  exchange) and on a runtime without the hybrid groups.

What `require` means for each client of the service listener:

- **n8n** (the RPA node: runs and the credential test) offers `X25519MLKEM768` when n8n runs on Node 22.20 or later
  (24.5 or later on Node 24). On an older Node it is refused.
- **Windows machines** use Windows' own TLS. It offers a hybrid ML-KEM group only on the Windows builds Microsoft lists
  ([Windows 11 24H2 or later and Windows Server 2025](https://learn.microsoft.com/en-us/windows/win32/secauthn/tls-supported-groups-in-windows-11-24h2-and-later)),
  and only after an administrator turned the groups on: they are off by default
  ([Windows fleet, Post-quantum key exchange](../../docs/install/windows-fleet.md#post-quantum-key-exchange);
  `rpa status` on the machine says whether they are on). Every other Windows machine is refused, Windows Server 2019 (which has no TLS 1.3)
  included.
- **The image's health check** is a Node client of the image's own Node: it passes. With the one argument
  `--admin-listener` it asks the same `/healthz` on the admin listener (`RPA_CONTROL_ADMIN_LISTEN`), which keeps the
  default TLS options under `require` (HTTPS when it is not on the loopback, plain HTTP on it). The Docker health
  check runs it without the argument, on the service listener.
- **Kubernetes probes** over HTTPS come from the kubelet, a client of your cluster's, which may offer no hybrid group.
  The Helm chart's probes always run the image's health check in place of the kubelet's HTTPS request, on the
  service listener, so `control.tls.postQuantum: require` (which sets this setting) leaves them working
  ([RPA Control on Kubernetes](../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod)).
- **The AWS network load balancer's HTTPS health check** (Terraform module `aws-ecs-control`, `type = "network"`) is a
  client of AWS's. We have not tested whether it offers a hybrid group; if it does not, every task fails the check and
  ECS replaces it again and again. The module has no input for this setting in this version, so it runs with `prefer`.

How to check what a connection got: the RPA Control credential test in n8n names the key exchange ([Post-quantum
cryptography](../../docs/reference/security.md#post-quantum-cryptography)).

### Metrics

`GET /metrics` on the admin listener, with `Authorization: Bearer <metrics token>`. The token is one of the file
`RPA_CONTROL_METRICS_TOKEN_FILE` names: one line, or two while the token is changed, each `rpa_mt_` and at least 43
base64url characters. The service keeps only their SHA-256 and compares in constant time. The metrics token opens
`/metrics` and nothing else. Without the setting, every call to `/metrics` is refused. A call without a valid token
gets `401` `unauthorized` with `WWW-Authenticate: Bearer`, as `/healthz` does, and nothing else. Each replica answers
its own `/metrics`. One way to make a token:

```sh
(umask 077 && printf 'rpa_mt_%s\n' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > metrics-token)
```

To change the token without a gap, put the new one on a second line, restart, move the scraper to it, then remove
the old line and restart again. A file that holds anything else stops the start with one line that names the
setting and never the content:

```
RPA_CONTROL_METRICS_TOKEN_FILE must hold a metrics token (rpa_mt_ and at least 43 base64url characters), or two of them on two lines while the token is changed
```

The answer is Prometheus text, gauges and three counters. Counts and fixed names: never a machine name, a
key's name, a token, a hash or a payload. The `pool` label of `rpa_control_runs_waiting` and `rpa_control_machines` holds the pool's name, and nothing else of RPA Control's metrics names a pool (RPA Queue's `feeds` label names the pool a queue feeds, below). Database numbers are read at most once per 5 seconds; when the
database cannot be read they are left out and `rpa_control_database_up` is `0`. The numbers of each pool (machines
online and free, runs waiting, the longest wait) are on the admin API and the console instead
([Admin API](#admin-api)), for the people and keys that may list machines.

| Metric | Meaning |
|---|---|
| `rpa_control_database_up` | `1` when the last read of the database for metrics succeeded |
| `rpa_control_leader` | `1` while this replica leads |
| `rpa_control_machines_connected` | Machines with an authenticated connection to this replica |
| `rpa_control_channels_open` | Data channels open on this replica |
| `rpa_control_runs_waiting{pool}` | Workers waiting for a free machine, by pool: one sample for each pool that has a machine row, `0` when none waits, on the replica that leads (the others show `0`) |
| `rpa_control_service_connections` | Connections open on the service listener of this replica, at most `RPA_CONTROL_SERVICE_MAX_CONNECTIONS`; left out of a scrape when the count cannot be read |
| `rpa_control_data_channel_open_timeouts_total` | Counter: opens a machine did not answer with its data channel within 10 seconds, on this replica since it started; each one is also logged as `machine did not open its data channel` with the machine id |
| `rpa_control_machines{pool,status}` | Enrolled machines by pool and status (`pending`, `active`, `revoked`, `released`). A pool has one spelling here, whatever the letter case of its machines' pool names |
| `rpa_control_audit_outbox_pending` | Audit events waiting for delivery to the audit address (`0` when no audit address is set: nothing is delivered then) |
| `rpa_control_audit_outbox_abandoned` | Audit events given up after 7 days of failed delivery (kept) |
| `rpa_control_audit_outbox_lag_seconds` | Age of the oldest audit event waiting for delivery (`0` when none waits, or when no audit address is set) |
| `rpa_control_audit_delivered_total` | Counter: audit events this replica delivered since it started |
| `rpa_control_audit_delivery_failures_total` | Counter: audit deliveries (requests) of this replica that failed since it started |

RPA Queue names the same series with `rpa_queue_`: `rpa_queue_leader`, `rpa_queue_audit_outbox_pending`. It adds
`rpa_queue_items{queue,status}`, the work queue items not finished by queue and status (`new`, `deferred`,
`in_progress`, `review`), which RPA Control does not have. It has no
`rpa_queue_machines_connected`, `rpa_queue_channels_open`, `rpa_queue_runs_waiting`,
`rpa_queue_data_channel_open_timeouts_total` or `rpa_queue_machines`: the series are absent, not `0`
([Machine side off](#machine-side-off)). It has three series of its own, per thing its queues feed, label `feeds`
(`browser` or `pool:<name>`, as a person named it): `rpa_queue_feeds_limit` (the limit on runs at once),
`rpa_queue_feeds_in_progress` (the items in progress across its queues) and `rpa_queue_feeds_demand` (those plus the
items ready now), what a scaler needs to size the browser service or a pool ([Runs at once](#work-queues)). Two more
come from the replica that leads ([Following a pool's machines](#following-a-pools-machines)):
`rpa_queue_feeds_may_run` (the most runs at once now) and, for a followed pool only, `rpa_queue_feeds_read_up` (`1`
when it has a good answer from RPA Control of the last 15 seconds, else `0`). On the replica that does not lead they
have no sample while pools are followed.

RPA Queue has one more series per queue, label `queue`: `rpa_queue_oldest_ready_seconds`, how long the oldest item
that can be handed out now has been able to be handed out, in seconds. It counts from when the item was added, from
the time a deferred item was deferred to, or from when it became `new` again. Items in progress, in review or finished
do not count, and a queue with none that can be handed out shows `0`. It is read through an index of the items that can
be handed out (migration 0019), one row per queue however long the line. The alert `RPAQueueItemWaitingLong` reads it
([Monitoring](../../docs/reference/monitoring.md#rpaqueueitemwaitinglong)).

### Logs

One JSON object per line on stdout. Requests are logged by listener, method, path, status and duration. `/healthz` and
`/metrics` are logged only when they fail, and a refusal of either (`401`) only as the one line a minute of its token
check. A log line never holds a request header (`Authorization` above all), a query string, the
run metadata (`X-RPA-Run`), a token, a key, a queue payload or a database password, and an error is logged by its
code and message only. An error answer is `{"error": "<code>", "message": "..."}` and its message echoes nothing the
caller sent.

### Enrollment

`POST /v1/enroll` on the service listener (the protocol document gives the body and the answer). An enrollment token
(`rpa_et_…`) is made for a pool with 1 to 500 uses (default 1) and lives 1 to 168 hours (default 24); RPA Control
stores only its SHA-256. In one transaction an enrollment spends one use of the token, checks the proof (signed for
one of `RPA_CONTROL_PUBLIC_HOSTS`), and adds the machine (`active`, or `pending` with
`RPA_CONTROL_APPROVE_NEW_MACHINES=1`); a refusal uses nothing. A name that is taken is refused (`name_taken`, also in
another letter case) unless the request carries its current key, or an admin released it and the token is for the
same pool. A key enrolled under one `pending` or `active` name is refused for any other (`name_taken`). A revoked key
is never accepted again, by enrollment or by the machine leg. Every enrollment is an audit event `machine.enroll` with
`alert: true`.

### Audit delivery

RPA Control records who ran which bot on which machine and every change to machines, enrollment tokens, client keys and
the use of the admin key: [the audit events](../../docs/reference/audit-events.md), their fields, the signature and what
delivery promises. Each event is written in the database transaction of the change it records, and every data channel
gets two `bot.run` records written by the service itself.

Events wait in the audit outbox (a table of RPA Control's database). Set `RPA_CONTROL_AUDIT_URL` and
`RPA_CONTROL_AUDIT_HMAC_KEY_FILE` to deliver them to your SIEM: HTTPS `POST`s of JSON lines, at most 100 events per
request, signed with `X-RPA-Signature`, retried with backoff (1 s up to 5 minutes) for 7 days of failure, then marked
abandoned and kept. A `413` answer halves the batch (events and bytes) and sends it again at once, down to one event;
the smaller size is kept until a restart. One event refused alone with `413` is retried and given up on its own after
its 7 days, and the events behind it then go on. Each source is a lane of its own (RPA Control's events, and each
audit key's), with its own order, backoff, batch size and 7 days, so one sender's refused event cannot hold back another
sender's events. At least once, in order per source and process start (`instance`), with a stable `id` to drop repeats.
Delivered events are deleted after `RPA_CONTROL_AUDIT_RETENTION_DAYS`; an event that was not delivered never is. Without
an address the outbox keeps every event and delivers none.

`control audit` (or `GET /v1/admin/audit`) shows where events go (the host only), the backlog and its oldest event, the
abandoned events, and the last delivery and its last error.

The RPA node's events can go the same way ([Through RPA Control](../../docs/reference/audit-events.md#through-rpa-control)):
`POST /v1/audit` on the service listener takes them with an audit key (`control key create --audit`) and stores them in
the outbox, once per key, `instance` and `seq`, with `source` `rpa-node` and the key's `clientKey` added; they are then
delivered, abandoned and deleted as RPA Control's own events are. While 100,000 events of one audit key wait for
delivery, its next request is refused with `429`. `src/audit-intake.mjs`; the protocol document has the request.

### Machine list

`GET /v1/machines` on the service listener, with a client key (`Authorization: Bearer rpa_ck_…`): the machines of the pools
that key may use (name, pool, status, version, online, busy, last seen and the policy hash their last heartbeat declared),
for the RPA node's List Machines. It never takes the admin key, shows nothing of another pool, and holds no machine id,
key or address. `src/machines-route.mjs`; the protocol document has the answer.

`GET /v1/pools` beside it, with the same client key: the capacity of the key's pools now, in the fields of
`GET /v1/admin/pools` (below), at most one entry per pool the key names, from the replica that leads. It is for a tool
that powers machines on and off. Give such a tool a read-only key (`control key create --read-only --pools <a,b>`, or
**Read-only key** in the console): it reads these two lists of its pools and is refused `403` `forbidden` on every other
route. Its pools are kept apart from the pools a key reaches (`client_keys.read_pools`, migration 0015), so a route
that does not know it, and the previous release after a rollback, see a key that reaches nothing. No log line names a pool, and the metrics
name a pool only in the `pool` label of two series. [Pool capacity](../../docs/reference/rpa-control-protocol.md#pool-capacity) in the protocol
document has the answer.

### Work queues

`POST /v1/queues/<queue>/items` (add), `/v1/queues/<queue>/next` (claim, or peek) and `/v1/items/<id>/complete`,
`/extend` and `/defer` on the service listener, with a client key that names the queue (an audit key, which only posts
audit events, and a read-only key are refused 403 `forbidden` by name) ([Work queues](../../docs/reference/rpa-control-protocol.md#work-queues) in the protocol document). They run on the
replica that leads. A waiting claim holds no database connection: it waits in memory and is tried again when an item
of its queue may be ready. At most two adds are read and worked at once, so that a few adds of up to 16 MiB cannot
use up the replica's memory. The turns are shared fairly between client keys: one key holds at most one of them. The
others wait for their turn in the order they came, with their body not yet read and no database connection, and an
add that waits past the 30 s request limit ends as any slow request does. Every 5 seconds the leader's sweeper moves items whose lock ran out to `review` (audit event
`queue.item.review`, an alert), deferred items whose time came to `new`, and deletes `done` and `failed` items older
than the queue's retention (30 days). Each of the three takes batches of 500, each in its own transaction, and another
while a batch comes back full, up to 20 batches or 2 seconds a round, so up to 10,000 items of each every 5 seconds
([Capacity](../../docs/reference/capacity.md#work-queues) has what one runner measured). A queue's lock is 3,600 seconds (an item whose work outlasts it goes to `review`); this
version has no setting to change it, nor a queue's attempts (3) or retention. No log line, metric or audit event holds a payload, a result or an error text.
Each defer gives the attempt back and raises the item's `deferrals` by one (migration 0014); a resolve to `new` sets it
back to 0, and every answer that shows an item's attempt shows it too. A defer may name `maxDeferrals`: an item
deferred that often already goes to `review` instead (reason `deferred`, audit event `queue.item.review`, an alert),
its attempt given back. The service sets no limit of its own: the caller names it, and the work queue patterns name 30.
`src/queues.mjs`.

`control queue create <name> --feeds browser|pool:<name> [--limit <n>]` makes a queue (POST `/v1/admin/queues`). `control
item resolve <id> --to new|done|failed` decides an item in `review` (POST `/v1/admin/items/<id>/resolve`). For `item
resolve`, `new` runs it again, so a write that went out may be made twice. `done` and `failed` end it.

`control items <queue> [--status <status>] [--after <id>]` shows a queue's items of one status, `new` unless
`--status` names another, 100 at a time by id (GET `/v1/admin/queues/<queue>/items`). Each line holds the id, the
status, the attempt, how long ago the item last changed, its reference, and why it is in review or how it failed. It
never shows a payload, a result or an error text (`--json` shows the error text). `control item cancel <id>` ends an
item that waits, `new` or `deferred` (POST `/v1/admin/items/<id>/cancel`). It becomes `failed` with the failure kind
`cancelled` and is never handed out. Any other status is `409` `invalid_state`: an item a bot holds cannot be
cancelled. A cancel locks the item's row as a claim does, so of a cancel and a claim of one item exactly one wins. It
writes the audit event `queue.item.resolve` with `from` the item's status, `to: "failed"` and `reason: "cancel"`.

All four are RPA Queue's: RPA Control refuses them with `409` `queues_off` ([Two images](#two-images)).

**Runs at once.** Every queue RPA Queue makes feeds one thing, named when the queue is made and never changed: the
browser service (`--feeds browser`) or one Windows pool (`--feeds pool:<name>`, the pool's name in RPA Control). Each
thing fed has a limit on runs at once that a person sets, shared by every queue that feeds it: the first queue that
feeds it gives the limit (`--limit <n>`, 1 to 10,000), and after that `control feeds set <browser|pool:name> --limit <n>`
(POST `/v1/admin/feeds`), or the console's Queues page, changes it. The first limit and every change write the audit
event `queue.feeds.limit`. `control
feeds list` (GET `/v1/admin/feeds`) shows each with its limit, its items in progress and its items ready. A claim
hands out an item only while the items in progress across those queues are fewer than the limit, and never more than
its own Items at Once. When places are scarce, a free place goes to the queue whose next item has been ready longest,
among the queues with a claim waiting that has room; a queue keeps its turn for 3 seconds after its last poll, so a
workflow that is switched off holds no place back. A lower limit stops no run: claims hand out nothing more until fewer
are in progress. A complete, a defer, a lock that runs out, a resolve, a cancel or a raised limit wakes the waiting
claims of every queue of that thing.

#### Following a pool's machines

A pool's limit is a number a person sets. On its own, RPA Queue does not know whether the pool's machines are on: a
machine that is switched off for the night would still get items, and each would be deferred again and again until it
goes to a person. With `RPA_QUEUE_CONTROL_URL` and `RPA_QUEUE_CONTROL_KEY_FILE` set ([Settings](#settings)), RPA Queue
follows the machines of every pool its queues feed, and the backlog waits in the queue, untouched, while they are off.

- **The read.** The replica that leads asks RPA Control's `GET /v1/pools` ([Machine list](#machine-list)) every 3
  seconds, one request at a time, with the read-only key, over HTTPS that it verifies. It follows no redirect, uses no
  proxy, ends a request after 5 seconds and reads at most 64 KiB of an answer. A read that gets no answer, none in
  time, a `429` or a `5xx` (such as the `503` of the RPA Control replica that does not lead) is tried again after half
  a second. RPA Control gets no key of RPA Queue and no path to it. Make the key in RPA Control with
  `control key create --read-only --pools <a,b>`, naming every pool the queues feed, and give RPA Queue a network path
  to RPA Control's service listener. RPA Queue takes a read-only key only: RPA Control's answer says whether the key is
  one (`readOnly`), and with any other key RPA Queue hands out nothing to the pool and says why.
- **The rule.** For a followed pool, a claim hands out an item only while the items in progress across the pool's
  queues (`inProgress`) are fewer than `min(limit, online - max(0, (online - free) + runsWaiting - inProgress))`, with
  `online`, `free` and `runsWaiting` from RPA Control's last answer for the pool. The inner term is the work on the
  pool's machines that did not come from these queues (other workflows, or the queues RPA Control still holds), and it
  is never counted below 0, so the rule admits less, never more.
- **Fail closed.** A followed pool takes no new run unless RPA Control answered within the last 15 seconds and the
  answer names the pool. Nothing is handed out then, no attempt and no deferral is spent, and the items wait. A read
  that fails as above does not replace a good answer within those 15 seconds, while a refused key or an answer that
  cannot be read replaces it at once. A replica that starts to lead hands out nothing to a followed pool until its
  first answer. A lower number stops no run in progress. When what a pool can take rises, its waiting claims are woken,
  so a machine that comes back takes the next item within one interval.
- **Without the settings** a pool has its limit alone, as before, and a queue that feeds the browser service always
  has. Nothing is refused when a queue is made: a pool may get its first machine later, and a key may be fixed later.
  The state is shown, not enforced.

Each pool is in one state. `control feeds list`, `GET /v1/admin/feeds` and the console say it in words when it is not
`answered`:

| State | What it means |
|---|---|
| `answered` | Followed, and RPA Control answered for this pool within the last 15 seconds. A read since then that got no answer, or a `429` or `5xx`, does not change that. |
| `waiting` | RPA Queue has not had an answer from RPA Control yet since this replica began to lead: nothing is handed out to this pool until the first answer. |
| `unreachable` | RPA Control cannot be reached or did not answer in time: nothing is handed out to this pool until it answers. |
| `refused` | RPA Control refused the key in RPA_QUEUE_CONTROL_KEY_FILE: nothing is handed out to this pool until that file holds a read-only key for it that RPA Control accepts. When RPA Control answered but the key is not a read-only key (reason `key_not_read_only`), the words say so: The key in RPA_QUEUE_CONTROL_KEY_FILE is not a read-only key, and RPA Queue takes a read-only key only: nothing is handed out to this pool until that file holds one made with control key create --read-only --pools &lt;names&gt;. |
| `not_in_answer` | RPA Control's answer has no such pool: the key does not name it, or no machine is enrolled in it. Nothing is handed out to this pool. |
| `unreadable` | RPA Control's answer cannot be read: nothing is handed out to this pool until it can. |
| `not_followed` | RPA Queue does not follow this pool's machines (RPA_QUEUE_CONTROL_URL is not set): its limit on runs at once alone counts. |

What a person sees besides: each entry of `GET /v1/admin/feeds` gets `mayRunNow` (the most runs at once now: the
limit, or for a followed pool the smaller of the limit and what its machines can take now), `followed` and
`machinesOnline` (`null` unless answered), and a pool's entry `state` and, unless answered, `stateText`. The fields it
had are unchanged. `control feeds list` adds the columns MAY RUN NOW and MACHINES ONLINE and a line per pool with its
state in words, and the console's table of what the queues feed adds May run now and Machines online. The two metrics
are under [Metrics](#metrics). A change of a pool's state is one log line (a warning when the pool cannot be followed),
with a code such as `ETIMEDOUT`, `HTTP 401`, `key_not_read_only`, `EFBIG` or `invalid_answer`: never the key, an error
text or the answer.

### Review list

`GET /v1/review` on the service listener, with a client key: the items in `review` of the queues that key names, the
oldest first and at most 100, each with its queue, id, reference, attempt, deferrals, reason (`submitted`, `deferred`
or `lock_expired`) and since when, and how many are in review in all; never a payload, a result or an error text. An audit key or a read-only key is refused
403 `forbidden`, as on the queue routes. It is how the RPA node's List Review Items reads RPA Queue, and through it
RPA: Operations mails each item once when it goes to review. `src/review-route.mjs`; the protocol document has the
answer.

### One item

`GET /v1/items/<id>` or `GET /v1/queues/<queue>/items?reference=<text>` on the service listener, with a client key,
reads one item of a queue that key names. The answer has its status, `final` (true when RPA Queue does nothing more
with the item by itself: done, failed or review), attempt, deferrals, failure kind, review reason, times, result and
error text. It has the payload only with `payload=true`, and each such read writes the audit event `queue.peek`. An
item of a queue the key does not name gets the same `404` as an id that does not exist. An audit key or a read-only
key is refused 403 `forbidden`, as on the queue routes. `src/item-read-route.mjs`. The protocol document has the
answer and the rules of the query.

### Machine side off

RPA Queue is the image without the machine side, for example for browser bots with no Windows machine:

- **The service listener** has `/healthz`, the work queue routes, the review list and the audit intake. Enrollment
  (`POST /v1/enroll`), the machine leg (`/v1/machine`), the worker leg (`/v1/connect`), data channels (`/v1/data/…`),
  the machine list (`GET /v1/machines`) and pool capacity (`GET /v1/pools`) are not there. A request to any of them,
  plain or WebSocket, gets exactly the answer of a path that never existed (`404` `not_found`), and RPA Queue reads
  nothing of it.
- **Nothing of the machine side runs in the background.** Leadership stays: the replica that leads takes the queue
  writes, the long poll and the sweeper, and delivers audit events.
- **The admin API and the `control` command line** refuse `token`, `machines`, `pools`, `approve`, `release` and
  `revoke` (and their `/v1/admin/tokens`, `/v1/admin/machines` and `/v1/admin/pools` routes) with `409`
  `machines_off` and the sentence `RPA Queue holds the work queues only, so it has no enrollment tokens, machines or
  pools: those are in RPA Control.` `key create --pools` and `key create --read-only` are refused with `409`
  `machines_off` too. `key create --queues`, `key create --audit`, `queue create`, `feeds list`, `feeds set`,
  `items`, `item resolve`, `item cancel`, `audit` and the other `key` commands work. A key's open connections are always 0.
- **The console** has no Machines and no Enrollment tokens page, and its Client keys form makes keys for queues, or
  audit keys, only.
- **`/metrics`** leaves the machine side's series out ([Metrics](#metrics)).

### First-run files: `init`

`entrypoint.sh init [--host <name>]...` makes the files a single-host stack needs before the service and its database
start, and exits. In RPA Queue the folders are under `/var/lib/rpa-queue/`, the default host is `rpa-queue`, and the
settings below are its `RPA_QUEUE_` ones. It reads no setting and talks to no database or network. It runs as the image's user `node`, never
as root. Mount a named volume on each of its three folders:

| Folder | File | Mode | Read by |
|---|---|---|---|
| `/var/lib/rpa-control/tls/` (0700) | `tls_cert.pem`: the server certificate, then the CA certificate | 0444 | RPA Control (`RPA_CONTROL_TLS_CERT_FILE`) |
| | `tls_key.pem`: the server certificate's private key | 0400 | RPA Control (`RPA_CONTROL_TLS_KEY_FILE`) |
| `/var/lib/rpa-control/database/` (0755) | `database_password`: 32 random bytes in hex, one line | 0444 | RPA Control (`RPA_CONTROL_DATABASE_PASSWORD_FILE`) and the PostgreSQL container |
| `/var/lib/rpa-control/ca/` (0755) | `ca.pem`: the CA certificate | 0444 | n8n: the **CA Certificate** field of the RPA Control credential |

The certificate comes from a private CA that init makes for it. The CA's private key is never written anywhere, so
nothing can sign a second certificate under that CA. The certificate names each `--host` (default `rpa-control`), a
DNS name by the rule of `RPA_CONTROL_PUBLIC_HOSTS`, without a port. It is valid for 10 years from the day before.

init never replaces a file on its own. A second run changes nothing and prints `kept` for each file. If only `ca.pem`
is missing, init copies it again from `tls_cert.pem`. A set that is half made (a key without its certificate, a key
that does not fit, a file it cannot read, a `ca.pem` that did not issue the certificate, a certificate that does not
name every `--host`) is refused with one sentence that names the file and what to do, and nothing is written. When the
certificate ends within 30 days, or has ended, init says so and still exits 0.

`entrypoint.sh init --new-certificate [--host <name>]...` makes a new CA and certificate in place of the old ones.
Give n8n the new `ca.pem`, and start RPA Control again. It never touches the database password.

Each line on stderr names one file and whether it was made, kept or replaced. No secret and no file content is
printed. Exit codes: 0 done, 1 usage, 2 refused.

### A key for work queues without the admin key: `queue-key`

`entrypoint.sh queue-key <queue>[,<queue>...] [--feeds browser|pool:<name> [--limit <n>]] [--name <name>] [--expires <time>]` makes a client key for work queues
inside the RPA Queue container, next to the service, with the admin key off (RPA Control refuses it, see
[Two images](#two-images)):

```sh
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4
```

In one transaction it makes each queue named that does not exist yet, feeding what `--feeds` names (with `--limit` the
first time that thing is named, as for [Runs at once](#work-queues)), makes one client key that reaches exactly those
queues, and writes the audit events `queue.create` for each queue it made and `client-key.create`, with the actor
`container-command` ([Audit events](../../docs/reference/audit-events.md#events)). It prints the key on stdout, once, bound to the first of
`RPA_QUEUE_PUBLIC_HOSTS` (`rpa_ck_…@<host>`). Every other line goes to stderr. The key name defaults to `n8n`. Names,
the number of queues (64 at most) and the expiry follow the same rules as `control key create --queues`. It refuses a
database whose schema is not this build's, and opens no listener.

Who can run it: whoever may run commands in the container. They can already read the database password file and
write any row, so the command gives them no new right, and it leaves an audit event where a row written by hand leaves
none. It cannot make a pool, a read-only key, an audit key, an enrollment token or a machine, and it cannot change or
revoke anything. Those stay with the admin key and the console.

Exit codes: 0 done, 1 a wrong argument (nothing is made), 2 refused (a setting, the schema, the database, or the
image: RPA Control).

### Admin API

`/v1/admin/*` on the admin listener only: `tokens` (GET: every token that can still be used, then the newest ended
ones, 200 in all at least, each with `ended`, never a token or hash, and `endedNotShown`, how many ended ones are left
out; POST `{pool, uses?, hours?}`; POST `tokens/<id>/revoke`),
`machines` (GET: every machine with `online` and `busy` as this replica's machine leg knows them, and
`approveNewMachines`, whether a new machine waits for approval; POST
`machines/<name>/approve`, `release` or `revoke`), `pools` (GET, below), `client-keys` (GET: each key with its values and each value's open
connections; POST `{name, pools, queues, audit?, readOnly?, expiresAt?}` (`audit: true` with no pools or queues: an audit key; `readOnly: true` with pools and no queues: a read-only key); POST `client-keys/<id>/rotate` `{expiresAt?}`, POST
`client-keys/<id>/values/<value id>/revoke`, POST `client-keys/<id>/revoke`),
`queues` (RPA Queue: GET, each with what it feeds; POST `{name, feeds, limit?}`; GET `queues/<queue>/items?status=<status>[&after=<id>]`: a queue's items of one status,
100 at a time by id, with `next` when there are more, each with its reference, attempts, deferrals, failure kind,
`reason` when in review, error text and times but never its payload or result), `feeds` (RPA Queue: GET, each thing the queues feed with its
limit, queues, items in progress and ready, what may run now and, for a pool, whether its machines are followed, the
machines online and its state; POST `{feeds, limit}` sets a limit on runs at once), `items` (GET `items/<id>`: one item with its payload and result; POST
`items/<id>/resolve` `{to}`: an item in `review` becomes `new`, `done` or `failed`, with the audit event
`queue.item.resolve`, and POST `items/<id>/cancel`: an item that waits, `new` or `deferred`, becomes `failed` with
the failure kind `cancelled`, with the same event; any other status is `409` `invalid_state`; RPA Control answers
`queues`, `feeds` and `items`
with `409` `queues_off`, and a `queues` list in `client-keys` too) and `audit` (GET: the audit outbox, [Audit delivery](#audit-delivery)). Every request needs `Authorization: Bearer rpa_ak_…`, the break-glass admin key: it is
off unless `RPA_CONTROL_ADMIN_KEY_FILE` is set, always expires, and every use is an audit event `key.use`. A token or
client key is shown once, in the answer that makes it. A client key is handed out as `rpa_ck_…@<host>[:<port>]`, bound
to the first of `RPA_CONTROL_PUBLIC_HOSTS`, the form the RPA Control credential in n8n takes. Revoke and release mark
the machine, then drop its machine leg (revoke sends `revoked` first; release closes with `machine_released`); the
machine's next connection is refused. Making a token or client key, ending a token, revoking a client key and approving,
releasing or revoking a machine each write an audit event in the same transaction; requests refused for want of a valid
admin key are counted and written as one `key.use` event per minute.

`GET /v1/admin/pools` (`control pools`) answers which pool is short of machines: `{"pools": [{"pool", "active",
"online", "free", "runsWaiting", "runsWaitingForMachine", "longestWaitMs"}]}`, one entry for each pool that has a
machine pending or active or a run waiting, by name without regard to case. `active` counts the pool's machines with
status `active`; the rest is what the replica that leads holds now: machines online, machines free (online, not busy
and not reserved for a run), runs waiting for one of the pool's machines (`runsWaitingForMachine`: how many of them
asked for one machine by name), and how long the longest of them has waited in milliseconds (`null` when none waits).
A run whose machine is opening its data channel, and a resume, are not counted. The list has one entry per pool of the
machines table at most, so it is never longer than the machine list. It is for the same readers as the machine list
(the admin key, and every console role on the Machines page), and the replica that does not lead passes it on as every
admin request. RPA Control's `/metrics` holds a pool's name only in the `pool` label of `rpa_control_runs_waiting` and
`rpa_control_machines`. RPA Queue's holds the name of each pool its queues feed, in the `feeds` label ([Metrics](#metrics)).

To end an enrollment token that leaked, `control token list` shows the tokens (id, pool, uses left, expiry, never the
token itself): every token that can still be used, then the newest ended ones, 200 lines in all at least, and a last
line that says how many older ended tokens it leaves out. `control token revoke <id>` (or POST
`/v1/admin/tokens/<id>/revoke`) ends one at once: it is refused at enrollment like an unknown one, a second call answers
the same, and the first writes an audit event `token.revoke`.

If the admin key has expired, the command line says so before it sends anything, and the service logs one warning at
start: set `RPA_CONTROL_ADMIN_KEY_EXPIRES` to a future time and start RPA Control again with the new value. The
setting is read when RPA Control's container is made, so on the compose stack that is `docker compose --profile control
up -d`, not `docker compose restart`. A caller of the API always gets the same 401.

To turn off a client key that leaked, revoke it by its id (`control key list` shows the ids, never a key): `control key
revoke <id>`, or POST `/v1/admin/client-keys/<id>/revoke`. It sets `revoked_at` once (a second call answers the same and
changes nothing), records an audit event `client-key.revoke`, and ends the key's waiting connections and open channels
on the replica that answered with close code 4401 and reason `unauthorized`; a worker that connects with it afterwards is
refused as for an unknown key. In RPA Queue it ends the key's waiting work queue claims the same way, each with `401`
`unauthorized` and no item, and so does the end of one value or a value that expires. Only the replica that leads holds
connections ([Two replicas](#two-replicas)), so those are all of them.

#### Changing a client key with no downtime

A client key can have two values at once, both accepted, so n8n moves to a new value without a refused run:

1. `control key rotate <id>`. The new value ends when the key does (no expiry if the key has none), unless
   `--expires <time>` gives it another end. It prints the new value once, as `rpa_ck_…@<host>`, with its expiry, and
   the command of step 4 with the old value's id.
2. Paste the new value as the Client Key of the RPA Control credential in n8n and save it. Runs that start from then on
   use it; runs under way finish on the old one.
3. Check: `control key list` shows the key's old and new value, each with its open connections. Wait until the old
   value has 0 (a run that started before step 2 has ended).
4. `control key revoke <id> --value <old value id>`: the old value is refused from then on, like an unknown key, and
   any connection it still had is ended; the new value goes on as the key's only value.

Both values are stored as SHA-256 hashes, each with an id, the time it was made and an optional expiry; a value past
its expiry is refused like an unknown one, and its open connections end within a second. A key has two values at most:
`rotate` is refused (`two_values`, 409) while it has two, so two admins rotating at once (on either replica) get one
new value and one refusal, never a third value or a value replaced after it was shown. A key whose value has expired
is rotated only with `--expires` (without it: `key_expired`, 409). The only value of a key cannot be revoked on its
own (`last_value`, 409): revoke the key. Every rotation and every value ended is an audit event
(`client-key.rotate`, `client-key.revoke-value`), and `bot.run` names the value a run used (`clientKey.value`). To end
the new value instead (it leaked before you used it), revoke it by its id the same way.

#### Changing the admin key

The admin key file may hold two keys, one per line, and RPA Control accepts both, so with two replicas the key is
changed without a moment where one replica refuses what the other accepts:

1. Make a new key (below) and add it as the second line of the file (the Secret or `control-secrets/admin_key`); set
   `RPA_CONTROL_ADMIN_KEY_EXPIRES` to its end if it moves. Restart the replicas one after the other.
2. Remove the old key's line and restart the replicas one after the other again. Each `key.use` audit event names the
   `fingerprint` of the line it used, so the audit shows when the old line is no longer used
   ([audit events](../../docs/reference/audit-events.md)).

`RPA_CONTROL_ADMIN_KEY_EXPIRES` holds for both keys. The `control` commands read the same file: they send its first key,
and the second only when the first is refused as unauthorized.

Two command lines use it. Inside the image, next to the service, `entrypoint.sh control <command>` reads the
service's own settings: the admin listener (`RPA_CONTROL_ADMIN_LISTEN`, reached on the loopback when it is on every
address), the admin key file, and when the admin listener serves TLS the certificate file and the first public host
([TLS on the admin listener](#tls-on-the-admin-listener)). It reads no other (the service checks the rest when it
starts). In the Compose stack, where the admin listener is on the container's loopback only:

```sh
docker compose exec control /opt/rpa-control/entrypoint.sh control token --pool finance
docker compose exec control /opt/rpa-control/entrypoint.sh control key create --pools finance
docker compose exec control /opt/rpa-control/entrypoint.sh control key create --audit
docker compose exec control /opt/rpa-control/entrypoint.sh control key create --read-only --pools finance
docker compose exec control /opt/rpa-control/entrypoint.sh control machines
docker compose exec control /opt/rpa-control/entrypoint.sh control pools
docker compose exec control /opt/rpa-control/entrypoint.sh control key rotate <id>
docker compose exec control /opt/rpa-control/entrypoint.sh control key revoke <id>
docker compose exec control /opt/rpa-control/entrypoint.sh control item resolve <id> --to failed
docker compose exec control /opt/rpa-control/entrypoint.sh control audit
```

The work queues and their keys are made in RPA Queue, with the same `control` command inside its own container
(RPA Control refuses both, see [Two images](#two-images)):

```sh
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control queue create invoices --feeds browser --limit 4
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control feeds list
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control key create --queues invoices
docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh control item resolve <id> --to failed
```

From another computer that reaches the admin listener (a tunnel or `kubectl port-forward`), `npx n8n-nodes-rpa control`
does the same with `--admin-url` and the admin key in a file or on standard input. When the admin listener serves TLS,
give it `--admin-url https://127.0.0.1:8081`, the CA in `--ca-file` and the certificate's name (the first public host)
in `--tls-name`.

Make an admin key once, into a file only the service can read:

```sh
(umask 077 && printf 'rpa_ak_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" > admin-key)
```

### Console

`/console` on the admin listener, only when single sign-on is configured (`RPA_CONTROL_OIDC_ISSUER`,
`RPA_CONTROL_OIDC_CLIENT_ID`, `RPA_CONTROL_OIDC_CLIENT_SECRET_FILE`, `RPA_CONTROL_CONSOLE_URL`); without them every
`/console` path is `404`, and it is never on the service listener. Sign-in is OpenID Connect with the authorization code
flow and PKCE; there are no local users. A user's role (`admin`, `operator` or `viewer`) comes from the roles claim of
the ID token; a user with none gets "no access" and no session. Sessions are database rows (only the SHA-256 of the
cookie's value is stored) that end after 30 minutes without a request or 8 hours after sign-in; every request that
changes something needs the session's CSRF token. The pages are Machines, Enrollment tokens, Client keys, Queues and
Sessions (`src/console/pages/`; no Machines or Enrollment tokens page in RPA Queue, and no Queues page in RPA Control); their actions call the same functions as the admin API (`src/admin.mjs`) and write the same
audit events, with the console user as the actor and `via: "console"`. Setting it up with Entra ID or Keycloak, and
what each role may do: [The RPA Control console with single sign-on](../../docs/install/rpa-control-console.md). The
source is `src/console/`; the console's own audit events are `console.sign-in`, `console.sign-in-refused`,
`console.sign-out`, `console.refused` and `console.sessions-end`
([audit events](../../docs/reference/audit-events.md)). With two replicas the leader serves the
console, and the other passes console requests on to it like every admin request ([Two replicas](#two-replicas)).

The stylesheet is part of each page, and there is no stylesheet path. The pages' Content-Security-Policy allows that
one stylesheet by its SHA-256 and no other style or script. Every console path but the three of the sign-in needs a
session. Without one, a path the console does not have is answered like one it has: the redirect to sign-in (or
`401` for a form), never a `404` that tells the two apart. When the identity provider's discovery document cannot be read or is refused, sign-ins get the same
"Sign-in is not available" page for the next 5 seconds without asking the provider again.

### Two replicas

RPA Control can run as two replicas on one database, of which one leads at a time. The lead is a lease: the one row of
the `leader` table (never a session lock, so it works through PgBouncer in transaction mode and survives a host that
vanished). `src/leader.mjs` has the details.

- **Renewal and takeover.** The leader renews the lease every 3 s; a renewal that fails or gets no answer within 1 s
  is tried again 1 s later. When the lease has not been renewed for 10 s, on the database's clock, the other replica
  takes it over: it raises the `epoch` by one and records an audit event `control.failover` (reason `expired`, an
  alert). A planned stop (`SIGTERM`, a rolling update) gives the lease up first, and the other replica takes it at its
  next try, within 3 s (reason `released`). Plan with these: the other replica leads within 10 s of losing the leader,
  within 3 s of a planned stop.
- **Fencing.** A leader that has not renewed within 7 s, on its own monotonic clock (a lost database, a slow one, a
  long pause), stops leading: it closes every machine leg, waiting worker and data channel with close code 1012 and
  reason `not_leader`, and serves nothing more until it leads again. It leaves the lease row as it is, so the takeover
  waits out the lease and records the loss as `expired`, with the alert. Every write a leader makes checks its `epoch`
  in the same transaction, with the leader row locked, so a replica that lost the lease (paused, cut off) cannot write
  once the other has taken over.
- **A database outage**, also with one replica: 7 s after the leader last reached the database it closes every
  machine and worker connection, and nothing leads until the database answers again; then a replica takes the lease
  (10 s after its last renewal, on the database's clock). A run on a resumable data channel continues only if the
  database is back within the run's lease, 60 s by default; any other run in progress ends with an unknown outcome.
  Meanwhile every request but `/healthz` and `/metrics`, and every `control` command, is answered `not_leader`, as
  during a takeover: the log line `could not reach the leader row` says it is the database.
- **Clocks.** The 3 s between the fence (7 s) and the takeover (10 s) are the margin that keeps two replicas from
  serving at once. It assumes that the database's clock does not jump forward by 3 s or more during a lease (keep the
  database servers on NTP, also across a Postgres failover) and that a replica's timers are not late by that much; a
  replica paused for longer serves nothing new when it wakes and closes its connections at once, and its writes are
  refused by the database. Neither the replicas' clocks nor their difference matter otherwise.
- **Health and routing.** Both replicas answer `/healthz` and `/metrics`, each with its own token (use the health
  command for liveness and readiness on both). On the service
  listener the one that does not lead answers every other request and WebSocket upgrade (machine leg, worker leg, data
  channels, enrollment, the machine list) with `503`, `Retry-After: 1` and the error `not_leader`; a replica that loses
  the lease while it handles a request answers the same, possibly after it read the request, and has spent and kept
  nothing. Machines and n8n
  ask again on a new connection (n8n within a fraction of a second, a machine's own connection within seconds), so a
  load balancer or a Kubernetes Service in front of both replicas brings them to the leader, though about half of the
  first tries reach the replica that does not lead.
- **The admin listener on either replica.** The replica that does not lead passes every admin request but `/healthz`
  and `/metrics` on to the leader and returns its answer, so the admin API, the console and the `control` commands work
  on either replica. It checks each request itself first. An admin API request without a valid admin key (it reads
  the same key file) gets the leader's `401` there and is never passed on. A console request is passed on only when
  it is one of the two sign-in routes (`/console/login`, `/console/callback`) or carries a
  session cookie of the console's form. Any other console request gets the leader's answer without a session there:
  the redirect to sign-in, or `401` for a form. The leader writes where its admin listener is (its address on the network, as its database
  connection shows it, and the port) into the `leader` row with the lease; the other replica calls only an IP address
  on its own admin port, never a loopback or link-local one. The hop is encrypted and authenticated (AES-256-GCM) under
  a key the replicas share through the database (made once by a leader, never logged), so the caller's admin key or
  console cookie, the request and the answer (which may hold a key or token made just now) do not cross the network in
  the clear between the replicas, and an address in the row that is not a replica learns nothing. When the admin
  listener serves TLS ([TLS on the admin listener](#tls-on-the-admin-listener)) the hop is HTTPS as well, checked
  against the certificate file and the first public host, with the same envelope inside. The leader checks the
  caller's admin key as for a direct request, and counts and records the caller's address. It refuses, and runs
  nothing for, an envelope that is not valid, was seen before, is for another leader's term, or whose time is more
  than 30 s off its own clock; it logs a warning (with the reason only, at most once a minute) to check that the
  replicas' clocks agree (NTP) and that they use one database. A request passed on that reaches a replica that does not
  lead is answered `503 not_leader`, possibly after that replica read it, with nothing run for it, and is never passed
  on again. The replicas must reach each other's admin port (the
  chart's NetworkPolicy allows it between RPA Control's own pods). An admin listener on the loopback only
  (`RPA_CONTROL_ADMIN_LISTEN=127.0.0.1:8081`, the default) cannot be reached from the other replica: then the replica
  that does not lead answers `503 not_leader`, says once a minute in its log that it cannot pass admin requests on, and
  a `control` command run there says to run it in the leader's container. Whoever can read and write RPA Control's
  database is not defended against: they hold the key and can make admin credentials there already.
- **What machines and workers see.** Their connections close (or break, if the leader died), and both replicas answer
  `503 not_leader` until the other takes over: within 10 s of losing the leader, within 3 s of a planned stop. They then
  connect to the new leader. A desktop run resumes its data channel through the new leader when the machine, the
  engine and RPA Control all support the resumable data channel ([the protocol reference](../../docs/reference/rpa-control-protocol.md#resumable-data-channel)),
  within the run's lease; otherwise it ends with an unknown outcome and is not run again by itself.
- **What you see.** The leader logs `leading` with its `epoch`; a replica that stops leading logs `stopped leading`
  with the `reason`: `fenced` (an error: no renewal in time), `taken` (a warning: the other replica took over) or
  `released` (a stop). The `started` line says whether the replica leads (`leader`) and its name (`replica`: host name
  and process instance, as the `leader` row and `control.failover` name it). `rpa_control_leader` is `1` on the leader
  and `0` on the other: alert when its sum over the replicas is not 1 for a minute
  ([Monitoring](../../docs/reference/monitoring.md#rpacontrolnotoneleader) has the rule).
- **Admin commands** (`control token`, `control key`, `control audit` and the rest) work in either replica's container.
  When no replica leads just then, or the leader cannot be reached, they say so and how to find the leader (its log has
  `leading`, its `/metrics` says `rpa_control_leader 1`).
- **Audit delivery** belongs to the leader: it delivers while it leads, and a request in flight is cut off when it stops
  leading, before the other replica can start.

What works today: the lease, the fence and the takeover, and with them the machine legs, the worker legs, enrollment,
the admin API on either replica and audit delivery moving to the new leader, and a run in progress on a resumable
data channel: RPA Control keeps its record of the channel in the `channels` table, and the new leader routes the resume
by it. The chart (`control.replicas: 2`) and the ECS module (`desired_count = 2`) run two replicas; the compose profile
runs one. How to run two, what the balancer in front must do and how long a failover takes:
[Two replicas](../../docs/install/rpa-control-kubernetes.md#8-two-replicas).

## Migrations

Numbered SQL files, `0001_name.sql`, `0002_name.sql`, and so on. The runner applies each in its own transaction and
records it in `schema_migrations` with a SHA-256 checksum. It refuses to start on a gap in the numbers, on an edited
or renamed file that was already applied, or on a file that is not named `NNNN_lowercase_words.sql`. A restart with
nothing new is a no-op. Two processes starting at once apply each migration once: they are serialised by a row lock
inside the migration transaction. Nothing relies on session state, so the runner works through a connection pooler in
transaction mode (no advisory locks, no `LISTEN`, only `SET LOCAL`).

Rules for writing a migration:

- There are no down migrations. Each migration must keep the previous release's code working: add first, remove one
  release later. During a rolling upgrade the old replica keeps running on the new schema, but it would refuse a
  restart (see below), which is acceptable because the new replica is already up.
- A database that is ahead of the files (more versions applied than this build has) is refused with code `ahead`:
  start the newer build. For a rollback by one release, `migrate(pool, { allowAhead: true })` accepts it when every
  file's version is applied with a matching checksum: it logs one warning naming the versions, applies nothing and
  returns them in `ahead`. The service maps `RPA_CONTROL_ALLOW_NEWER_SCHEMA=1` to that option (`src/db.mjs` reads no
  environment variable). Use it only to run the previous release for a rollback, and turn it off again after you roll
  forward. A gap, a renamed file or a checksum mismatch is refused in both modes.
- Machine and queue names are unique without regard to ASCII case (A to Z only; `0003_names_ascii_case.sql`), on
  `translate(name, 'A..Z', 'a..z')` and not `lower()`, which follows the database's collation. That migration covers
  `machines.name` and `queues.name` only. Pool names (on `machines`, `tokens` and `client_keys`) and the names in
  `client_keys.pools`, `client_keys.read_pools` and `client_keys.queues` are not covered by the database: later service code compares them
  and must use `foldName` and `foldSql` from `src/names.mjs`. An item's `queue` is the stored spelling of the queue
  (an exact foreign key). A database that already holds two names differing only in case makes that migration stop
  with `MigrationError` code `name_clash`, naming them (at most two names per group and 20 groups; control
  characters shown as `?`) and changing nothing; rename or delete one of each pair and start again.
- One public key belongs to one `pending` or `active` machine (`0009_machine_key_one_name.sql`, a unique index on
  `machines.public_key` among those rows; a revoked or released row may share a key). A database where one key is
  held by two or more such names makes that migration stop with `MigrationError` code `key_clash`, naming them in the
  same way and changing and deleting nothing; with the previous release, revoke or release all but one name of each
  group (revoke when the key may have been copied: it then stays refused for every name), and start again. It waits
  for writes to `machines` like the case rule above.
- That migration waits for writes to `machines` and `queues` (heartbeats included) and makes new ones wait while it
  runs. Each attempt waits at most 5 s for its locks, it is tried 5 times with a pause of 0.2 s times the attempt
  number between tries (about 27 s at most), then fails with code `lock` and changes nothing. Run it when machine and
  queue writes are quiet.
- Never edit a migration that has been released; add the next numbered file.
- No `BEGIN`, `COMMIT`, `ROLLBACK`, session `SET` (use `SET LOCAL`), advisory lock or `LISTEN` at top level; the tests
  check this. They are allowed inside a dollar-quoted function body.
- A migration runs with `lock_timeout` of 5 s, so one that waits for a lock another transaction holds does not queue
  every other query on that table behind it: it rolls back and is retried (5 attempts), then fails naming the file.

## Database roles

The service needs a database of its own and no right on anything else, including the database n8n uses.
Production uses two roles:

- an **owner** role that runs the migrations and owns the tables and triggers;
- a **runtime** role with `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the data tables only (and `SELECT` alone on
  `schema_migrations` and its lock table: the runner removes write rights on those two from every role but the
  owner), so a compromised service cannot drop the triggers that protect the leader row and the audit outbox.

A lab may use one role for both, as the compose stack does: the service then owns the tables, and the triggers stop
mistakes, not a compromised service. The exact statements are at the top of `migrations/0001_init.sql`. There is no code
to switch roles:

- The **migration step** runs `migrate` with the owner role's connection string: a job or an init step, once per
  release. The runtime role cannot run it.
- The **service** calls `verifySchema` at start with the runtime role's connection string and refuses to start when
  the schema is behind (`MigrationError` code `behind`). It is one read of `schema_migrations`: no lock, no write, no
  DDL, and it works through a pooler.

Error codes (`MigrationError.code`): `gap`, `name`, `checksum`, `ahead`, `behind` (verify only), `lock`, `name_clash`,
`key_clash`, `owner` (the database belongs to the other image) and `earlier` (a database of an earlier release).

## Tests

```sh
pnpm --filter n8n-rpa-control test
```

Tests that need Postgres are skipped, with a message, when `RPA_CONTROL_TEST_DATABASE_URL` is not set. CI sets
`RPA_CONTROL_REQUIRE_DB=1`, which makes a missing database fail the run instead.

To run them, create the roles and database with `test/setup-roles.sql` (as the server's superuser, with
`RPA_CONTROL_OWNER_PASSWORD` and `RPA_CONTROL_APP_PASSWORD` in the environment), then set
`RPA_CONTROL_TEST_DATABASE_URL` to the owner role's connection string and `RPA_CONTROL_TEST_APP_DATABASE_URL` to the
runtime role's. The owner needs `CREATEDB`: some tests create and drop their own database. Run the suite a second time
with both URLs pointing at PgBouncer in transaction mode (set `auth_dbname` to `rpa_control` so the pooler's own lookup
connection does not stay in the databases the tests drop). Set `RPA_CONTROL_TEST_POOLED=1` for that run: the teardown then does not wait for the pooler's idle server connections. `setup-roles.sql` also grants the owner `pg_signal_backend`, which dropping a test database needs when an autovacuum worker is in it.

`test/console-browser.test.js` runs the console in Chromium as well: it also needs `RPA_CONTROL_TEST_PLAYWRIGHT_CORE`
set to the folder of a playwright-core (for example the engine's, `packages/engine/node_modules/playwright-core`, with
its browser from `npx playwright install chromium`; `RPA_CONTROL_TEST_BROWSER_CHANNEL=chrome` uses an installed Google
Chrome instead). RPA Control itself never depends on playwright-core. CI runs it on the Postgres 17 leg only. It drives
the console with one replica, and with two through the one that does not lead (and across a takeover);
`RPA_CONTROL_TEST_SCREENSHOTS` set to a folder saves a screenshot of each step of the two-replica run there (CI uploads
them as the `console-screenshots` artifact).

The tests of a database that stops answering, refuses or hangs at start use `test/pg-stub.js`, a stand-in Postgres
server in the test process, and need no database. The signal and exit-code tests run the service in a child process
(POSIX signals: skipped on Windows).

`test/endpoints-refuse.test.js` keeps the rule that every endpoint is authenticated. It walks every route and upgrade
of both listeners, in both roles, on a replica that leads and on one that does not, with the console on and off. It
calls each one without a credential and with well-formed wrong ones, and fails on any answer that is not a refusal.
The console's two sign-in routes, the start of a sign-in and its callback, are its only exceptions, by name. The machine leg answers its upgrade with one
challenge and checks the machine's key inside the connection.
