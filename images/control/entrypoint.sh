#!/bin/sh
# The RPA Control image's entrypoint (no tini: the service is the only process, registers its own signal handlers and
# starts no child, and `exec` makes it PID 1, so a stop signal reaches it directly).
#   serve (the default)   start the service. It never migrates: it refuses a schema that does not match its build.
#   migrate               apply the pending migrations and exit.
#   migrate-and-serve     migrate, then serve (a single-host stack: docker-compose.yml).
# Every setting is an RPA_CONTROL_* variable (README.md); secrets only as files (RPA_CONTROL_*_FILE). Nothing here
# reads or prints one. The root file system may be read-only: nothing is written outside /tmp.
set -eu
APP=/opt/rpa-control
case "${1:-serve}" in
  serve) ;;
  migrate)
    exec node --disable-sigusr1 "$APP/src/migrate.mjs"
    ;;
  migrate-and-serve)
    node --disable-sigusr1 "$APP/src/migrate.mjs"
    ;;
  # A `control` command (the admin CLI, run with `docker compose exec` or `docker run`) gets its own case here, before
  # the catch-all: `exec node --disable-sigusr1 "$APP/src/<cli>.mjs" "$@"` after `shift`.
  *)
    echo "usage: entrypoint.sh [serve|migrate|migrate-and-serve]" >&2
    exit 2
    ;;
esac
exec node --disable-sigusr1 "$APP/src/server.mjs"
