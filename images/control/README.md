# RPA Control

The service that holds machine enrollment, pools, work queues and the audit outbox for RPA. This package so far holds
its Postgres schema (`migrations/`) and the migration runner (`src/db.mjs`).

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
  returns them in `ahead`. The service will map `RPA_CONTROL_ALLOW_NEWER_SCHEMA=1` to that option (this package reads no
  environment variable). Use it only to run the previous release for a rollback, and turn it off again after you roll
  forward. A gap, a renamed file or a checksum mismatch is refused in both modes.
- Machine and queue names are unique without regard to ASCII case (A to Z only; `0003_names_ascii_case.sql`), on
  `translate(name, 'A..Z', 'a..z')` and not `lower()`, which follows the database's collation. That migration covers
  `machines.name` and `queues.name` only. Pool names (on `machines`, `tokens` and `client_keys`) and the names in
  `client_keys.pools` and `client_keys.queues` are not covered by the database: later service code compares them
  and must use `foldName` and `foldSql` from `src/names.mjs`. An item's `queue` is the stored spelling of the queue
  (an exact foreign key). A database that already holds two names differing only in case makes that migration stop
  with `MigrationError` code `name_clash`, naming them (at most two names per group and 20 groups; control
  characters shown as `?`) and changing nothing; rename or delete one of each pair and start again.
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

A lab may use one role for both. The exact statements are at the top of `migrations/0001_init.sql`. There is no code
to switch roles:

- The **migration step** runs `migrate` with the owner role's connection string: a job or an init step, once per
  release. The runtime role cannot run it.
- The **service** calls `verifySchema` at start with the runtime role's connection string and refuses to start when
  the schema is behind (`MigrationError` code `behind`). It is one read of `schema_migrations`: no lock, no write, no
  DDL, and it works through a pooler.

Error codes (`MigrationError.code`): `gap`, `name`, `checksum`, `ahead`, `behind` (verify only), `lock`, `name_clash`.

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
