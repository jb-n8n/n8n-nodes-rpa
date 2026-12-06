#!/bin/sh
# The entrypoint of both images, RPA Queue (/opt/rpa-queue/entrypoint.sh) and RPA Control (/opt/rpa-control/entrypoint.sh):
# the folder it is in is the image's, and the service reads its role from the role file there (src/role.mjs). No tini:
# the service is the only process, registers its own signal handlers and starts no child, and `exec` makes it PID 1,
# so a stop signal reaches it directly.
#   serve (the default)   start the service. It never migrates: it refuses a schema that does not match its build.
#   migrate               apply the pending migrations and exit.
#   migrate-and-serve     migrate, then serve (a single-host stack: docker-compose.yml).
#   control <command>     the admin command line, run next to the service (README.md: Admin API).
#   init [--new-certificate] [--host <name>]...
#                         make the first-run files of a single-host stack and exit: a database password, a private CA
#                         and one server certificate, in /var/lib/rpa-queue or /var/lib/rpa-control (src/init.mjs).
#                         Reads no setting.
#   queue-key <queue>[,<queue>...] [--feeds browser|pool:<name> [--limit <n>]] [--name <name>] [--expires <time>]
#                         make work queues and a client key for them alone, next to the service, without the admin key
#                         (src/queue-key.mjs); a new queue names what it feeds, and the first queue that feeds a thing
#                         gives its limit on runs at once. Prints the key alone on stdout. RPA Queue only: RPA Control
#                         refuses it.
# Every setting is an environment variable with the image's prefix, RPA_QUEUE_ or RPA_CONTROL_ (README.md); secrets
# only as files (*_FILE). Nothing here reads or prints one. The root file system may be read-only: nothing is written
# outside /tmp (where serve writes its health token file, /tmp/rpa-queue/health-token or /tmp/rpa-control/health-token
# unless HEALTH_TOKEN_FILE says otherwise), except by init into the volumes mounted at /var/lib/rpa-queue or
# /var/lib/rpa-control (tls, database, ca).
set -eu
APP=$(dirname "$0")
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
    # loopback and reads the admin key from the ADMIN_KEY_FILE setting.
    shift
    exec node --disable-sigusr1 "$APP/src/admin-cli.mjs" "$@"
    ;;
  init)
    # A one-shot step before the service and its database start (a compose init service), as the image's user `node`.
    shift
    exec node --disable-sigusr1 "$APP/src/init.mjs" "$@"
    ;;
  queue-key)
    # Next to a running RPA Queue: `/opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4`. It reads the service's own
    # settings (the database's), and never the admin key.
    shift
    exec node --disable-sigusr1 "$APP/src/queue-key.mjs" "$@"
    ;;
  *)
    echo "usage: entrypoint.sh [serve|migrate|migrate-and-serve|control <command>|init [--new-certificate] [--host <name>]...|queue-key <queue>[,<queue>...] [--feeds browser|pool:<name> [--limit <n>]] [--name <name>] [--expires <time>]]" >&2
    exit 2
    ;;
esac
exec node --disable-sigusr1 "$APP/src/server.mjs"
