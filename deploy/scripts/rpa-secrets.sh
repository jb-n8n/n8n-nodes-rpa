#!/bin/sh
# Makes the Secrets that hold the values RPA generates itself, in one namespace, each only where it is missing:
#
#   deploy/scripts/rpa-secrets.sh --namespace <namespace> [--control] [--queue] [--dry-run]
#
#   rpa-browser-token    key token: the browser service's token (always)
#   rpa-browser-metrics  key metrics-token: the token that reads the browser service's /metrics (always)
#   rpa-control          keys admin-key and hmac-key: RPA Control's admin key and audit signing key (--control)
#   rpa-control-metrics  key metrics-token: the token that reads RPA Control's /metrics (--control)
#   rpa-queue            keys admin-key and hmac-key: the same for RPA Queue (--queue)
#   rpa-queue-metrics    key metrics-token: the same for RPA Queue (--queue)
#
# The metrics tokens have Secrets of their own because the monitoring stack reads them. It needs read access to those
# Secrets only. What else it may read is set by its own role: see "What the Prometheus Operator can read" in
# docs/reference/monitoring.md.
#
# What each value is made of, 32 random bytes from openssl rand each time:
#   token      64 lower-case hex characters (the browser service takes 32 characters or more, without spaces)
#   hmac-key   64 lower-case hex characters (RPA Control and RPA Queue take 32 characters or more)
#   admin-key  rpa_ak_ and the bytes in base64url without padding, 43 characters (the admin key's only form)
#   metrics-token  rpa_mt_ and the bytes in base64url without padding, 43 characters (the metrics token's form)
# None ends with a newline.
#
# Each value goes from openssl through awk, which checks its form and writes the Secret's manifest, straight into
# kubectl create -f - on standard input. No value is in a shell variable, on a command line, in a file or on the
# terminal. When openssl or awk fails, kubectl reads nothing and makes nothing ("no objects passed to create"). It is
# kubectl create, never apply and never --save-config: those would copy the values into an annotation.
#
# A Secret that exists is kept as it is, whatever it holds. Nothing is replaced, changed or deleted, so running this
# again is safe. To make a new value, delete that Secret yourself and run this again.
#
# At the end it prints three lists: made, kept, and still needed (the objects whose content only you have: the
# database addresses, the certificates and the CA ConfigMaps), each with the docs page and heading that make it. Then
# the chart values that name the Secrets it makes.
# --dry-run prints the lists ("to make" in place of "made") and makes nothing.
#
# Exit 0 when nothing failed, 1 when a Secret was not made (it stops there and names it), 2 for a wrong argument, a
# missing tool or shell tracing. kubectl uses your current context, or KUBECONFIG.

me=rpa-secrets

# Shell tracing would print what the shell runs: refuse it before anything runs.
case $- in
  *x*)
    printf '%s: shell tracing is on (sh -x or set -x): run it without -x\n' "$me" >&2
    exit 2
    ;;
esac

set -eu
umask 077

usage() {
  cat <<'EOF'
Usage: deploy/scripts/rpa-secrets.sh --namespace <namespace> [--control] [--queue] [--dry-run]

Makes, only where missing, the Secrets of the values RPA generates: rpa-browser-token and rpa-browser-metrics
(always), rpa-control and rpa-control-metrics (with --control), rpa-queue and rpa-queue-metrics (with --queue). Never
replaces a Secret that exists and never prints a value. Then lists what it made, what it kept and what is still needed from you, and the
chart values that name the Secrets.
EOF
}

die() {
  printf '%s: %s\n' "$me" "$1" >&2
  exit "${2:-1}"
}

ns=
control=0
queue=0
dry=0
while [ $# -gt 0 ]; do
  case $1 in
    --namespace)
      [ $# -ge 2 ] || die '--namespace needs a namespace name' 2
      ns=$2
      shift 2
      ;;
    --namespace=*)
      ns=${1#*=}
      shift
      ;;
    --control) control=1; shift ;;
    --queue) queue=1; shift ;;
    --dry-run) dry=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die 'it takes only the arguments above' 2 ;;
  esac
done

[ -n "$ns" ] || { usage >&2; die '--namespace is required' 2; }
case $ns in
  *[!a-z0-9-]* | -* | *-)
    die '--namespace must be a namespace name: lower-case letters, digits and -, starting and ending with a letter or digit' 2
    ;;
esac
[ ${#ns} -le 63 ] || die '--namespace must be a namespace name of at most 63 characters' 2

for tool in openssl kubectl awk; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found: install it and run this again (nothing was made)" 2
done

made=
kept=
needed=
needed_how=
values=

# The lists, as they stand. The Secret names are the only text: never a value.
report() {
  if [ "$dry" = 1 ]; then printf 'to make: %s\n' "${made:-none}"; else printf 'made: %s\n' "${made:-none}"; fi
  printf 'kept: %s\n' "${kept:-none}"
  printf 'still needed: %s\n' "${needed:-none}"
  [ -z "$needed_how" ] || printf '%s' "$needed_how"
  [ -z "$values" ] || printf 'chart values:\n%s' "$values"
}

# exists <kind> <name>: 0 when the object is in the namespace, 1 when it is not. Stops when kubectl cannot tell.
exists() {
  found=$(kubectl -n "$ns" get "$1" "$2" --ignore-not-found -o name) || {
    printf '%s: could not read the %s %s in namespace %s (kubectl get failed, as it says above),' "$me" "$1" "$2" "$ns" >&2
    printf ' so nothing more was made\n' >&2
    report
    exit 1
  }
  [ -n "$found" ]
}

# generate <key>:<form>...: one line of openssl output per key, in order. A failure stops it early, so awk sees too few
# lines and writes nothing.
generate() {
  for spec in "$@"; do
    case ${spec#*:} in
      hex) openssl rand -hex 32 || exit 1 ;;
      admin | metrics) openssl rand -base64 32 || exit 1 ;;
      *) exit 1 ;;
    esac
  done
}

# manifest <name> <key>:<form>...: the Secret's manifest, written only once every line has the form its key needs
# (hex: 64 lower-case hex characters; admin and metrics: 32 bytes in base64, made base64url and given the rpa_ak_ or
# rpa_mt_ prefix), and nothing otherwise. The names and forms are on awk's command line, the values reach it on
# standard input only.
manifest() {
  name=$1
  shift
  awk -v name="$name" -v specs="$*" '
    BEGIN { n = split(specs, spec, " "); ok = n > 0 }
    {
      i++
      if (i > n) { ok = 0; next }
      split(spec[i], s, ":")
      key[i] = s[1]
      v = $0
      if (s[2] == "hex") {
        if (length(v) != 64 || v !~ "^[0-9a-f]+$") ok = 0
      } else if (s[2] == "admin" || s[2] == "metrics") {
        if (length(v) != 44 || v !~ "^[A-Za-z0-9+/]+=$") ok = 0
        gsub("[+]", "-", v)
        gsub("/", "_", v)
        sub("=$", "", v)
        # 32 bytes end in 4 zero bits: the canonical last character, as RPA reads the key back.
        if (substr(v, 43, 1) !~ "^[AEIMQUYcgkosw048]$") ok = 0
        v = (s[2] == "admin" ? "rpa_ak_" : "rpa_mt_") v
      } else ok = 0
      value[i] = v
    }
    END {
      if (!ok || i != n) exit 1
      print "apiVersion: v1"
      print "kind: Secret"
      print "metadata:"
      print "  name: " name
      print "type: Opaque"
      print "stringData:"
      for (j = 1; j <= n; j++) printf "  %s: \"%s\"\n", key[j], value[j]
    }'
}

# make_secret <name> <key>:<form>...: kept when it exists; otherwise made from new values, or the run stops here.
make_secret() {
  name=$1
  shift
  if exists secret "$name"; then
    kept="${kept:+$kept }$name"
    return 0
  fi
  if [ "$dry" = 1 ]; then
    made="${made:+$made }$name"
    return 0
  fi
  # kubectl's own messages are not shown: it read the values. Its output says only that the Secret was created.
  if generate "$@" | manifest "$name" "$@" | kubectl -n "$ns" create -f - >/dev/null 2>&1; then
    made="${made:+$made }$name"
  else
    {
      printf '%s: the Secret %s was not made: openssl, awk or kubectl create failed.' "$me" "$name"
      printf " kubectl's message is not shown, as it read the values. Check that namespace %s exists and that you may" "$ns"
      printf ' create Secrets in it (kubectl -n %s auth can-i create secrets), then run this again: what was made is kept.\n' "$ns"
    } >&2
    report
    exit 1
  fi
}

# need <kind> <name> <what> <page> <heading>: an object only you can make, listed while it is missing.
need() {
  if exists "$1" "$2"; then return 0; fi
  needed="${needed:+$needed }$2"
  needed_how="$needed_how  $2 ($1, $3): $4, \"$5\"
"
}

make_secret rpa-browser-token token:hex
make_secret rpa-browser-metrics metrics-token:metrics
if [ "$control" = 1 ]; then
  make_secret rpa-control admin-key:admin hmac-key:hex
  make_secret rpa-control-metrics metrics-token:metrics
fi
if [ "$queue" = 1 ]; then
  make_secret rpa-queue admin-key:admin hmac-key:hex
  make_secret rpa-queue-metrics metrics-token:metrics
fi
# The chart values that name them. The monitoring stack reads the metrics Secrets only. The audit key's value goes
# with <key>.audit.url, which only the reader knows: the chart refuses either one without the other.
chart_values() {
  values="$values  $1.adminKey.existingSecret: rpa-$1
  $1.audit.hmacKeySecret.name: rpa-$1 (only together with $1.audit.url, your audit collector's https:// address: the chart refuses one without the other)
  $1.metricsToken.existingSecret: rpa-$1-metrics (give the monitoring stack read access to this Secret only)
"
}
values="  metrics.token.existingSecret: rpa-browser-metrics (give the monitoring stack read access to this Secret only)
"
if [ "$control" = 1 ]; then chart_values control; fi
if [ "$queue" = 1 ]; then chart_values queue; fi

if [ "$control" = 1 ]; then
  page=docs/install/rpa-control-kubernetes.md
  need secret rpa-control-database 'keys url and owner-url, the database addresses' "$page" '3. The secrets'
  need secret rpa-control-tls 'with TLS in the pod' "$page" '3. The secrets'
  need configmap rpa-control-database-ca "when the database's certificate comes from a CA of its own" "$page" \
    '3. The secrets'
fi
if [ "$queue" = 1 ]; then
  page=docs/install/rpa-queue-kubernetes.md
  heading='2. The database and the secrets'
  need secret rpa-queue-database 'keys url and owner-url, the database addresses' "$page" "$heading"
  need secret rpa-queue-tls 'the certificate for its name in the cluster' "$page" "$heading"
  need configmap rpa-queue-database-ca "when the database's certificate comes from a CA of its own" "$page" "$heading"
fi

report
