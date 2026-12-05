#!/bin/sh
# The RPA Control image's entrypoint (no tini: the service is the only process, registers its own signal handlers and
# starts no child, and `exec` makes it PID 1, so a stop signal reaches it directly).
#   serve (the default)   start the service. It never migrates: it refuses a schema that does not match its build.
#   migrate               apply the pending migrations and exit.
#   migrate-and-serve     migrate, then serve (a single-host stack: docker-compose.yml).
#   control <command>     the admin command line, run next to the service (README.md: Admin API).
#   init [--new-certificate] [--host <name>]...
#                         make the first-run files of a single-host stack and exit: a database password, a private CA
#                         and one server certificate, in /var/lib/rpa-control (src/init.mjs). Reads no setting.
#   queue-key <queue>[,<queue>...] [--name <name>] [--expires <time>]
#                         make work queues and a client key for them alone, next to the service, without the admin key
#                         (src/queue-key.mjs); prints the key alone on stdout.
# Every setting is an RPA_CONTROL_* variable (README.md); secrets only as files (RPA_CONTROL_*_FILE). Nothing here
# reads or prints one. The root file system may be read-only: nothing is written outside /tmp, except by init into the
# volumes mounted at /var/lib/rpa-control/tls, database and ca.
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
  init)
    # A one-shot step before `control` and `control-db` start (a compose init service), as the image's user `node`.
    shift
    exec node --disable-sigusr1 "$APP/src/init.mjs" "$@"
    ;;
  queue-key)
    # Next to a running service: `docker compose exec control /opt/rpa-control/entrypoint.sh queue-key invoices`. It
    # reads the service's own settings (the database's), and never the admin key.
    shift
    exec node --disable-sigusr1 "$APP/src/queue-key.mjs" "$@"
    ;;
  *)
    echo "usage: entrypoint.sh [serve|migrate|migrate-and-serve|control <command>|init [--new-certificate] [--host <name>]...|queue-key <queue>[,<queue>...] [--name <name>] [--expires <time>]]" >&2
    exit 2
    ;;
esac
exec node --disable-sigusr1 "$APP/src/server.mjs"
