# RPA Control

The service that holds machine enrollment, pools, work queues and the audit outbox for RPA. This package so far holds
its Postgres schema (`migrations/`), the migration runner (`src/db.mjs`) and the service process (`src/server.mjs`):
two listeners with `/healthz` and `/metrics`. The machine leg, the worker leg, enrollment, the queue API and the admin
API are added to it in later releases.

## Running the service

```sh
node src/server.mjs
```

At start it reads its settings, checks the database schema as the runtime role (it never migrates: run the migration
step first, see below) and opens two listeners:

- the **service listener** (machines and n8n workers; network rules: those subnets only), and
- the **admin listener** (console, admin API and `/metrics`; reachable by administrators only), on another port.

Each listener serves only its own paths: an admin path is `404` on the service listener and the reverse. `GET /healthz`
is on both: `200 {"status":"ok"}` while the process runs and has a database connection, `503 {"status":"unavailable"}`
otherwise (and while it shuts down). It is true on every replica, leader or not. A setting that is missing or wrong,
or a schema that does not match the build, stops the service at start with one log line naming the setting.

### Settings

Secrets are read from files only (`*_FILE`, for example a mounted Kubernetes or Docker secret). A secret in the
environment is refused at start: any `RPA_CONTROL_` name ending in `_KEY`, `_TOKEN`, `_PASSWORD` or `_SECRET` (use the
`_FILE` form), a database URL with a password in it, and `PGPASSWORD`. An `RPA_CONTROL_` name the version does not
know is logged as a warning and ignored. The variables Kubernetes adds for a Service named `rpa-control`
(`RPA_CONTROL_SERVICE_HOST`, `RPA_CONTROL_PORT`, ...) are ignored; no setting has a name of that form.

| Setting | Meaning | Default |
|---|---|---|
| `RPA_CONTROL_PUBLIC_HOSTS` | The host names machines dial, comma-separated, lowercase, with `:port` only when it is not 443 (`rpa.example.com,rpa.example.com:8443`). Machines' signed texts name one of them, and RPA Control checks them against this list, never against the request's `Host`. | required |
| `RPA_CONTROL_DATABASE_URL_FILE` | A file holding the `postgres://` URL of the runtime role, password included. | one of these two is required |
| `RPA_CONTROL_DATABASE_URL` | The `postgres://` URL without a password (refused with one). | |
| `RPA_CONTROL_DATABASE_PASSWORD_FILE` | A file holding the password, for a URL that has none. | none |
| `RPA_CONTROL_DATABASE_POOL_MAX` | Database connections at most, 1 to 100. | `10` |
| `RPA_CONTROL_ALLOW_NEWER_SCHEMA` | `1`: start on a database migrated by the next release (a rollback by one release; see Migrations). | `0` |
| `RPA_CONTROL_SERVICE_LISTEN` | `[host:]port` of the service listener (an IPv6 host in brackets). | `8080`, every address |
| `RPA_CONTROL_ADMIN_LISTEN` | `[host:]port` of the admin listener; must be another port. | `8081`, every address |
| `RPA_CONTROL_TRUSTED_PROXIES` | Addresses or CIDR ranges of the proxies in front of the service. When a connection comes from one, the per-address limits count the client address it reports in `X-Forwarded-For` (the nearest one no trusted proxy added); otherwise they count the connection's address. IPv6 addresses count by their /64. A range covering every address is refused. | none |
| `RPA_CONTROL_REQUIRE_POLICY` | `1`: refuse a worker that sends no policy hash (`X-RPA-Policy-Hash`). Only presence is checked: the hash is declared by the worker, not verified. | `0` |

Switches take `1` or `0`; anything else is refused.

### Metrics

`GET /metrics` on the admin listener, Prometheus text, gauges only. Counts and fixed names: never a machine name, a
pool, a key's name, a token, a hash or a payload. Database numbers are read at most once per 5 seconds; when the
database cannot be read they are left out and `rpa_control_database_up` is `0`.

| Metric | Meaning |
|---|---|
| `rpa_control_database_up` | `1` when the last read of the database for metrics succeeded |
| `rpa_control_leader` | `1` while this replica leads |
| `rpa_control_machines_connected` | Machines with an authenticated connection to this replica |
| `rpa_control_channels_open` | Data channels open on this replica |
| `rpa_control_runs_waiting` | Workers waiting for a free machine on this replica |
| `rpa_control_machines{status}` | Enrolled machines by status (`pending`, `active`, `revoked`, `released`) |
| `rpa_control_queue_items{queue,status}` | Work queue items by queue and status (`new`, `deferred`, `in_progress`, `review`) |
| `rpa_control_audit_outbox_pending` | Audit events not yet delivered |
| `rpa_control_audit_outbox_abandoned` | Audit events given up after 7 days of failed delivery (kept) |
| `rpa_control_audit_outbox_lag_seconds` | Age of the oldest audit event not yet delivered |

### Logs

One JSON object per line on stdout. Requests are logged by listener, method, path, status and duration; `/healthz` and
`/metrics` only when they fail. A log line never holds a request header (`Authorization` above all), a query string, the
run metadata (`X-RPA-Run`), a token, a key, a queue payload or a database password, and an error is logged by its
code and message only. An error answer is `{"error": "<code>", "message": "..."}` and its message echoes nothing the
caller sent.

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

A lab may use one role for both. The exact statements are at the top of `migrations/0001_init.sql`. There is no code
to switch roles:

- The **migration step** runs `migrate` with the owner role's connection string: a job or an init step, once per
  release. The runtime role cannot run it.
- The **service** calls `verifySchema` at start with the runtime role's connection string and refuses to start when
  the schema is behind (`MigrationError` code `behind`). It is one read of `schema_migrations`: no lock, no write, no
  DDL, and it works through a pooler.

Error codes (`MigrationError.code`): `gap`, `name`, `checksum`, `ahead`, `behind` (verify only), `lock`.

## Tests

```sh
pnpm --filter n8n-rpa-control test
```

Tests that need Postgres are skipped, with a message, when `RPA_CONTROL_TEST_DATABASE_URL` is not set. CI sets
`RPA_CONTROL_REQUIRE_DB=1`, which makes a missing database fail the run instead.

To run them, create the roles and database with `test/setup-roles.sql` (as the server's superuser, with
`RPA_CONTROL_OWNER_PASSWORD` and `RPA_CONTROL_APP_PASSWORD` in the environment), then set
`RPA_CONTROL_TEST_DATABASE_URL` to the owner role's connection string and `RPA_CONTROL_TEST_APP_DATABASE_URL` to the
runtime role's. The owner needs `CREATEDB`: two tests create and drop their own database. Run the suite a second time
with both URLs pointing at PgBouncer in transaction mode (set `auth_dbname` to `rpa_control` so the pooler's own lookup
connection does not stay in the databases the tests drop).
