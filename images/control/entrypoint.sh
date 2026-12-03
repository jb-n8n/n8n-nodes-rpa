#!/bin/sh
# The RPA Control image's entrypoint (no tini: the service is the only process, registers its own signal handlers and
# starts no child, and `exec` makes it PID 1, so a stop signal reaches it directly).
#   serve (the default)   start the service. It never migrates: it refuses a schema that does not match its build.
#   migrate               apply the pending migrations and exit.
#   migrate-and-serve     migrate, then serve (a single-host stack: docker-compose.yml).
#   control <command>     the admin command line, run next to the service (README.md: Admin API).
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
  control)
    # The admin command line (src/admin-cli.mjs), next to a running service: `docker compose exec control
    # /opt/rpa-control/entrypoint.sh control token --pool finance`. It reaches the admin listener on this container's
    # loopback and reads the admin key from RPA_CONTROL_ADMIN_KEY_FILE.
    shift
    exec node --disable-sigusr1 "$APP/src/admin-cli.mjs" "$@"
    ;;
  *)
    echo "usage: entrypoint.sh [serve|migrate|migrate-and-serve|control <command>]" >&2
    exit 2
    ;;
esac
exec node --disable-sigusr1 "$APP/src/server.mjs"
