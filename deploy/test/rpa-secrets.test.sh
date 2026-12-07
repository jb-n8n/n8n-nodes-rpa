#!/bin/sh
# The secrets script (deploy/scripts/rpa-secrets.sh) against a stand-in kubectl, first on PATH, that records the
# arguments of every call and, for kubectl create -f -, what it read: the byte count, the Secret's name, its keys and
# whether each value has the form RPA takes. The stand-in never keeps a value. Needs a POSIX shell, awk, grep and
# openssl. Run with: make -C deploy scripts
#
# It checks: a first run makes the browser token, its metrics Secret, rpa-control and rpa-queue (admin and audit keys
# only) and their metrics Secrets (the metrics token only) with the right keys and forms, and names them in the chart
# values; no value is
# on a command line or in the output; a second run, or a run where a Secret exists, keeps it and creates nothing for
# it; --dry-run creates nothing; the objects still needed are listed while they are missing; a failed openssl, a value
# of the wrong form or a refused create makes nothing more and names the Secret; a missing tool, shell tracing and a
# wrong argument stop it before kubectl runs.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT="$HERE/../scripts/rpa-secrets.sh"
SH=$(command -v sh)
T=$(mktemp -d "${TMPDIR:-/tmp}/rpa-secrets-test.XXXXXX")
trap 'rm -rf "$T"' EXIT

FAILED=0
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  FAILED=1
}
pass() { printf 'ok: %s\n' "$*"; }

# The stand-in kubectl. EXISTING names the objects that exist, FAIL_CREATE a Secret whose create is refused, FAIL_GET=1
# makes every get fail.
mkdir "$T/bin"
cat >"$T/bin/kubectl" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$LOG/args"
[ "$1" = -n ] && [ "$2" = t ] || { echo "stand-in kubectl: expected -n t first" >&2; exit 9; }
case $3 in
  get)
    [ "${FAIL_GET:-}" != 1 ] || { echo "stand-in kubectl: the server is not there" >&2; exit 1; }
    for e in ${EXISTING:-}; do
      if [ "$e" = "$5" ]; then printf '%s/%s\n' "$4" "$5"; exit 0; fi
    done
    exit 0
    ;;
  create)
    [ "$4 $5" = "-f -" ] && [ $# = 5 ] || { echo "stand-in kubectl: expected create -f -" >&2; exit 9; }
    # One line per create: name, keys, bytes, and whether every value has its form. The values stay in awk.
    awk '
      { bytes += length($0) + 1 }
      /^  name: / { name = substr($0, 9) }
      /^stringData:$/ { data = 1; next }
      data && /^  [a-z-]+: "/ {
        k = $1; sub(":$", "", k); v = $2; gsub("\"", "", v); keys = keys " " k
        if (k == "token" || k == "hmac-key") good = length(v) == 64 && v ~ "^[0-9a-f]+$"
        else if (k == "admin-key") good = length(v) == 50 && v ~ "^rpa_ak_[A-Za-z0-9_-]+$"
        else if (k == "metrics-token") good = length(v) == 50 && v ~ "^rpa_mt_[A-Za-z0-9_-]+$"
        else good = 0
        if (!good) bad = 1
      }
      END {
        if (bytes == 0) { print "empty" ; exit 1 }
        printf "name=%s keys=%s bytes=%d values=%s\n", name, substr(keys, 2), bytes, (bad || keys == "") ? "bad" : "ok"
      }' >>"$LOG/creates" || { echo "error: no objects passed to create" >&2; exit 1; }
    name=$(tail -n 1 "$LOG/creates" | sed 's/^name=\([^ ]*\) .*/\1/')
    if [ "$name" = "${FAIL_CREATE:-}" ]; then echo "stand-in kubectl: refused" >&2; exit 1; fi
    printf 'secret/%s created\n' "$name"
    ;;
  *) echo "stand-in kubectl: not expected: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$T/bin/kubectl"
# An openssl that fails, and one that prints a value of the wrong form.
mkdir "$T/openssl-fails" "$T/openssl-short"
printf '#!/bin/sh\necho "stand-in openssl: no randomness" >&2\nexit 1\n' >"$T/openssl-fails/openssl"
printf '#!/bin/sh\necho abc\n' >"$T/openssl-short/openssl"
chmod +x "$T/openssl-fails/openssl" "$T/openssl-short/openssl"
# PATHs without kubectl, and without openssl: awk and the other tool only.
mkdir "$T/no-kubectl" "$T/no-openssl"
ln -s "$(command -v awk)" "$T/no-kubectl/awk"
ln -s "$(command -v openssl)" "$T/no-kubectl/openssl"
ln -s "$(command -v awk)" "$T/no-openssl/awk"
ln -s "$T/bin/kubectl" "$T/no-openssl/kubectl"

# Each case's log is a folder of its own under $T/log, apart from the tool folders above, whose names some cases share.
mkdir "$T/log"
# run <case> <PATH> [arguments...]: runs the script with the stand-in, its log in $T/log/<case>; sets OUT, ERR, STATUS.
run() {
  LOG="$T/log/$1"
  export LOG
  mkdir "$LOG"
  : >"$LOG/args"
  : >"$LOG/creates"
  path=$2
  shift 2
  set +e
  PATH="$path" "$SH" "$SCRIPT" "$@" >"$LOG/out" 2>"$LOG/err"
  STATUS=$?
  set -e
  OUT=$(cat "$LOG/out")
  ERR=$(cat "$LOG/err")
}
P="$T/bin:$PATH"
# No value of 32 characters or more on any kubectl command line, and none of 40 or more in what the script prints.
no_value_shown() {
  ! grep -Eq '[A-Za-z0-9_-]{32,}' "$LOG/args" || fail "$1: a value was on a command line"
  ! cat "$LOG/out" "$LOG/err" | grep -Eq '[A-Za-z0-9+/_-]{40,}' || fail "$1: a value was printed"
}

# 1. The first run makes all six, each with its keys and their forms. The metrics tokens are in Secrets of their own.
run first "$P" --namespace t --control --queue
[ "$STATUS" = 0 ] || fail "first run: exit $STATUS: $ERR"
printf '%s\n' "$OUT" | grep -qx 'made: rpa-browser-token rpa-browser-metrics rpa-control rpa-control-metrics rpa-queue rpa-queue-metrics' || fail "first run: the Secrets were not made: $OUT"
printf '%s\n' "$OUT" | grep -qx 'kept: none' || fail "first run: kept is not none"
grep -qx 'name=rpa-browser-token keys=token bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: the token Secret is not as it should be: $(cat "$LOG/creates")"
grep -qx 'name=rpa-browser-metrics keys=metrics-token bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: rpa-browser-metrics is not as it should be"
grep -qx 'name=rpa-control keys=admin-key hmac-key bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: rpa-control is not as it should be"
grep -qx 'name=rpa-control-metrics keys=metrics-token bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: rpa-control-metrics is not as it should be"
grep -qx 'name=rpa-queue keys=admin-key hmac-key bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: rpa-queue is not as it should be"
grep -qx 'name=rpa-queue-metrics keys=metrics-token bytes=[0-9]* values=ok' "$LOG/creates" || fail "first run: rpa-queue-metrics is not as it should be"
[ "$(grep -c . "$LOG/creates")" = 6 ] || fail "first run: not exactly six creates"
! grep -Eq 'apply|replace|patch|delete|--force|--save-config|--from-literal' "$LOG/args" || fail "first run: kubectl was asked to change something"
no_value_shown "first run"
for name in rpa-control-database rpa-control-tls rpa-control-database-ca rpa-queue-database rpa-queue-tls rpa-queue-database-ca; do
  printf '%s\n' "$OUT" | grep -Eq "^still needed: (.* )?$name( |\$)" || fail "first run: $name is not listed as still needed"
done
printf '%s\n' "$OUT" | grep -q '^  rpa-control-tls (secret, .*): docs/install/rpa-control-kubernetes.md, "3. The secrets"$' || fail "first run: no docs heading for rpa-control-tls"
printf '%s\n' "$OUT" | grep -q '^  rpa-queue-database-ca (configmap, .*): docs/install/rpa-queue-kubernetes.md, "2. The database and the secrets"$' || fail "first run: no docs heading for rpa-queue-database-ca"
printf '%s\n' "$OUT" | grep -qx '  metrics.token.existingSecret: rpa-browser-metrics (.*)' || fail "first run: no chart value for the browser's metrics token"
for c in control queue; do
  printf '%s\n' "$OUT" | grep -qx "  $c.adminKey.existingSecret: rpa-$c" || fail "first run: no chart value for $c's admin key"
  printf '%s\n' "$OUT" | grep -qx "  $c.metricsToken.existingSecret: rpa-$c-metrics (.*)" || fail "first run: no chart value for $c's metrics token"
  # The chart takes the audit key's Secret only with $c.audit.url, so the line says so.
  printf '%s\n' "$OUT" | grep -qx "  $c.audit.hmacKeySecret.name: rpa-$c (only together with $c.audit.url, .*)" || fail "first run: the chart value for $c's audit key does not say it needs $c.audit.url"
done
[ "$FAILED" = 0 ] && pass "a first run makes the token, rpa-control, rpa-queue and the metrics Secrets of all three, and shows no value"

# 2. A second run keeps them all and creates nothing.
EXISTING="rpa-browser-token rpa-browser-metrics rpa-control rpa-control-metrics rpa-queue rpa-queue-metrics"
export EXISTING
run second "$P" --namespace t --control --queue
unset EXISTING
[ "$STATUS" = 0 ] || fail "second run: exit $STATUS: $ERR"
printf '%s\n' "$OUT" | grep -qx 'kept: rpa-browser-token rpa-browser-metrics rpa-control rpa-control-metrics rpa-queue rpa-queue-metrics' || fail "second run: an existing Secret was not kept: $OUT"
printf '%s\n' "$OUT" | grep -qx 'made: none' || fail "second run: something was made"
! grep -q 'create' "$LOG/args" || fail "second run: an existing Secret was touched"
no_value_shown "second run"
[ "$FAILED" = 0 ] && pass "a second run keeps every Secret and creates nothing"

# 3. One that exists is kept, the others are made; an object still needed that exists is not listed.
EXISTING="rpa-control rpa-control-tls"
export EXISTING
run some "$P" --namespace t --control --queue
unset EXISTING
[ "$STATUS" = 0 ] || fail "some exist: exit $STATUS: $ERR"
printf '%s\n' "$OUT" | grep -qx 'made: rpa-browser-token rpa-browser-metrics rpa-control-metrics rpa-queue rpa-queue-metrics' || fail "some exist: made is wrong: $OUT"
printf '%s\n' "$OUT" | grep -qx 'kept: rpa-control' || fail "some exist: rpa-control was not kept"
! grep -q 'name=rpa-control ' "$LOG/creates" || fail "some exist: rpa-control was created again"
! printf '%s\n' "$OUT" | grep -q 'rpa-control-tls' || fail "some exist: rpa-control-tls exists but is listed as still needed"
[ "$FAILED" = 0 ] && pass "an existing Secret is kept beside new ones, and an existing object is not still needed"

# 4. Without --control and --queue: the browser's token and metrics token only. --dry-run creates nothing.
run token-only "$P" --namespace t
[ "$STATUS" = 0 ] && printf '%s\n' "$OUT" | grep -qx 'made: rpa-browser-token rpa-browser-metrics' && printf '%s\n' "$OUT" | grep -qx 'still needed: none' \
  || fail "token only: $OUT $ERR"
run dry "$P" --namespace t --control --queue --dry-run
[ "$STATUS" = 0 ] || fail "dry run: exit $STATUS: $ERR"
printf '%s\n' "$OUT" | grep -qx 'to make: rpa-browser-token rpa-browser-metrics rpa-control rpa-control-metrics rpa-queue rpa-queue-metrics' || fail "dry run: the list is wrong: $OUT"
! grep -q 'create' "$LOG/args" || fail "dry run: something was created"
[ "$FAILED" = 0 ] && pass "without flags only the browser's two Secrets, and --dry-run creates nothing"

# 5. A refused create stops the run there and names the Secret; what came before stays made.
FAIL_CREATE=rpa-control
export FAIL_CREATE
run refused "$P" --namespace t --control --queue
unset FAIL_CREATE
[ "$STATUS" = 1 ] || fail "refused create: exit $STATUS, not 1"
printf '%s\n' "$ERR" | grep -q 'the Secret rpa-control was not made' || fail "refused create: the Secret is not named: $ERR"
printf '%s\n' "$OUT" | grep -qx 'made: rpa-browser-token rpa-browser-metrics' || fail "refused create: the list of what was made is wrong: $OUT"
! grep -q 'name=rpa-control-metrics\|name=rpa-queue' "$LOG/creates" || fail "refused create: it went on after the failure"
no_value_shown "refused create"
[ "$FAILED" = 0 ] && pass "a refused create stops the run and names the Secret"

# 6. openssl fails, or prints a value of the wrong form: kubectl reads nothing, nothing is made.
for c in openssl-fails openssl-short; do
  run "$c" "$T/$c:$P" --namespace t --control
  [ "$STATUS" = 1 ] || fail "$c: exit $STATUS, not 1"
  printf '%s\n' "$ERR" | grep -q 'the Secret rpa-browser-token was not made' || fail "$c: the Secret is not named: $ERR"
  ! grep -q '^name=' "$LOG/creates" || fail "$c: a Secret was made: $(cat "$LOG/creates")"
  ! grep -q 'rpa-control' "$LOG/args" || fail "$c: it went on after the failure"
  printf '%s\n' "$OUT" | grep -qx 'made: none' || fail "$c: made is not none"
done
[ "$FAILED" = 0 ] && pass "a failed openssl or a value of the wrong form makes nothing"

# 7. kubectl cannot read the namespace: it stops before it makes anything.
FAIL_GET=1
export FAIL_GET
run no-server "$P" --namespace t --control
unset FAIL_GET
[ "$STATUS" = 1 ] && printf '%s\n' "$ERR" | grep -q 'could not read the secret rpa-browser-token' && ! grep -q create "$LOG/args" \
  || fail "get fails: exit $STATUS: $ERR"
[ "$FAILED" = 0 ] && pass "a failed get stops before anything is made"

# 8. A missing tool, shell tracing and a wrong argument stop it before kubectl runs.
run no-kubectl "$T/no-kubectl" --namespace t
[ "$STATUS" = 2 ] && printf '%s\n' "$ERR" | grep -q 'kubectl not found' || fail "no kubectl: exit $STATUS: $ERR"
run no-openssl "$T/no-openssl" --namespace t
[ "$STATUS" = 2 ] && printf '%s\n' "$ERR" | grep -q 'openssl not found' && [ ! -s "$LOG/args" ] || fail "no openssl: exit $STATUS: $ERR"
LOG="$T/log/traced"
mkdir "$LOG"
: >"$LOG/args"
set +e
PATH="$P" "$SH" -x "$SCRIPT" --namespace t --control >"$LOG/out" 2>"$LOG/err"
STATUS=$?
set -e
[ "$STATUS" = 2 ] && grep -q 'shell tracing is on' "$LOG/err" && [ ! -s "$LOG/args" ] || fail "sh -x: exit $STATUS: $(cat "$LOG/err")"
run no-namespace "$P" --control
[ "$STATUS" = 2 ] && printf '%s\n' "$ERR" | grep -q -- '--namespace is required' && [ ! -s "$LOG/args" ] || fail "no namespace: exit $STATUS: $ERR"
run bad-namespace "$P" --namespace Not_A_Name
[ "$STATUS" = 2 ] && [ ! -s "$LOG/args" ] || fail "bad namespace: exit $STATUS: $ERR"
run unknown "$P" --namespace t --force
[ "$STATUS" = 2 ] && [ ! -s "$LOG/args" ] || fail "unknown argument: exit $STATUS: $ERR"
[ "$FAILED" = 0 ] && pass "a missing tool, sh -x and a wrong argument stop it before kubectl runs"

if [ "$FAILED" != 0 ]; then
  echo "rpa-secrets test: FAILED" >&2
  exit 1
fi
echo "rpa-secrets test: all passed"
