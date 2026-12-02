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
  release later. Replicas roll one at a time and an image can be rolled back one release.
- A database that is ahead of the files (more versions applied than this build has, and every file matching) is not an
  error: older code starts on the newer schema, logs one warning, and `migrate` returns the extra versions in `ahead`.
- Never edit a migration that has been released; add the next numbered file.
- No `BEGIN`, `COMMIT`, `ROLLBACK`, session `SET` (use `SET LOCAL`), advisory lock or `LISTEN` at top level; the tests
  check this. They are allowed inside a dollar-quoted function body.
- A migration runs with `lock_timeout` of 5 s, so one that waits for a lock another transaction holds does not queue
  every other query on that table behind it: it rolls back and is retried (5 attempts), then fails naming the file.

## Database roles

The service needs a database of its own and no right on anything else, including the database n8n uses. Production
uses two roles: an **owner** role that runs the migrations and owns the tables and triggers, and a **runtime** role
with `SELECT`, `INSERT`, `UPDATE` and `DELETE` only, so a compromised service cannot drop the triggers that protect the
leader row and the audit outbox. A lab may use one role for both. The exact statements are at the top of
`migrations/0001_init.sql`. There is no code to switch roles: run the migration step with the owner's connection string
and the service with the runtime role's.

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
