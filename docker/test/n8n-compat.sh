#!/usr/bin/env bash
# The node on one n8n version, end to end, with the compose stack (docker-compose.yml): builds docker/n8n.Dockerfile on
# n8nio/n8n:<version> (the package packed from this checkout, installed in n8n's nodes folder as a community package
# is), starts it with the stack's browser, sample site and RPA Queue, and checks that
#   1. n8n itself loaded the RPA node and every credential the package lists (n8n's own node and credential types);
#   2. the setup command, run where n8n runs, makes the signing key, the browser credential, the sample site's login,
#      the import form and the agent entry;
#   3. every other shipped workflow imports, and the Hello world example runs: a screenshot of example.com and the
#      sample site's table (docker/test/n8n-compat-run.mjs, inside the container);
#   4. the daily retention pass of RPA: Operations, run by this n8n on rows made now, deletes nothing as shipped, and
#      with its cutoff moved ahead deletes exactly the run rows and the rejected and superseded step rows
#      (docker/test/n8n-retention-proof.mjs, inside the container);
#   5. approvals in the owner's project and a bot in a member's: the member's own read of playwright_steps finds none
#      of the owner's rows; RPA: Approved steps as shipped refuses the bot; `check layout` (with an API key of the
#      owner's) names it as shut out, and the member's workflows that use playwright_steps themselves; `check layout
#      --fix`, answered CHANGE at a terminal script(1) gives it, puts the workflows that call the reader on its list of
#      callers; then the reader gives the bot the owner's signed row, which its Run steps runs against the sample site,
#      and a row the member writes into its own playwright_steps is not what runs (docker/test/n8n-compat-tables.mjs,
#      in two phases around check layout, with an invited member's personal project). n8n here has no licence for team
#      projects, so `setup --profile enterprise` (which makes them) is not run here;
#   6. the step editor of RPA: Import and approve a bot on two copies of the form, the one setup made and a second
#      made as setup makes another: both publish, and each copy's editor address answers 200 with the shipped page in
#      n8n's sandbox (docker/test/n8n-compat-editor.mjs, inside the container: the second copy is left in place);
#   7. `setup --control` on n8n's command line way tests the RPA Control credential with the installed node's own
#      test, loaded outside n8n's process, against a stand-in on the container's loopback that answers as RPA Control
#      does (the stack has no RPA Control): it says connected, never "not known" (docker/test/n8n-compat-control.mjs);
#   8. last, RPA Queue of the default stack as docs/install/rpa-queue.md runs it: healthy with no port on the host;
#      queue-key makes a new queue that feeds the browser service and prints a client key bound to https://rpa-queue;
#      `setup --queue` on n8n's command line way, with that key in RPA_QUEUE_KEY and the CA certificate rpa-queue-init
#      made, makes the RPA Queue credential and says it is connected, over TLS on the stack's rpa-queue network; a
#      workflow with the installed node adds an item to the queue and a second claims and completes it
#      (docker/test/n8n-compat-queue.mjs, inside the container); the key is in no output of the command and no log of
#      n8n or RPA Queue; and the browser and sample site containers reach rpa-queue:443 neither by name nor by address.
# Usage: docker/test/n8n-compat.sh <n8n version>   (an n8n release, such as 2.49.9; not a dist-tag)
# Settings (environment): COMPAT_PROJECT, the compose project name (default rpacompat); COMPAT_N8N_PORT and
# COMPAT_SANDBOX_PORT and COMPAT_MAILPIT_PORT, the ports published on 127.0.0.1 (default 51078, 51080, 51025);
# COMPAT_KEEP=1 leaves the stack running. Secrets (the browser token, the encryption key, the owner's password) are
# made here, kept in a temporary env file and never printed; RPA Queue's client key is kept in a variable only, masked
# on GitHub Actions, and never printed. Needs docker with compose, node, curl, openssl and util-linux's script.
set -euo pipefail

version="${1:?usage: $0 <n8n version, such as 2.49.9>}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "not an n8n version: $version" >&2; exit 2; }
project="${COMPAT_PROJECT:-rpacompat}"
port="${COMPAT_N8N_PORT:-51078}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

tmp="$(mktemp -d)"
env_file="$tmp/env"
jar="$tmp/cookies"
compose() { docker compose --project-directory "$root" -f docker-compose.yml --env-file "$env_file" -p "$project" "$@"; }

finish() {
  status=$?
  if [ "$status" -ne 0 ] && [ -s "$env_file" ]; then
    echo "--- n8n's log (last 80 lines) ---" >&2
    compose logs --no-color --tail 80 n8n >&2 || true
  fi
  if [ "${COMPAT_KEEP:-}" != 1 ] && [ -s "$env_file" ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; fi
  rm -f "$env_file" "$jar"
  rmdir "$tmp" 2>/dev/null || true
  exit "$status"
}
trap finish EXIT
trap 'echo "n8n-compat: failed at line $LINENO: $BASH_COMMAND" >&2' ERR

(
  umask 077
  printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\nCOMPOSE_PROJECT_NAME=%s\nRPA_N8N_PORT=%s\nRPA_SANDBOX_PORT=%s\nRPA_MAILPIT_PORT=%s\nRPA_EXPORTS_DIR=%s\n' \
    "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" "$project" "$port" "${COMPAT_SANDBOX_PORT:-51080}" \
    "${COMPAT_MAILPIT_PORT:-51025}" "$tmp/exports" >"$env_file"
)
mkdir -p "$tmp/exports"

echo "== n8n $version: build"
docker build -q -f docker/n8n.Dockerfile --build-arg "N8N_IMAGE=n8nio/n8n:$version" -t "$project/n8n:local" . >/dev/null
compose build -q browser sandbox rpa-queue
compose up -d --no-build --quiet-pull

base="http://127.0.0.1:$port"
for _ in $(seq 1 90); do
  curl -fsS "$base/healthz/readiness" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "$base/healthz/readiness" >/dev/null || { echo "n8n did not get ready on $base" >&2; exit 1; }
running="$(compose exec -T n8n n8n --version | tail -n 1 | tr -d '\r')"
[ "$running" = "$version" ] || { echo "the container runs n8n $running, not $version" >&2; exit 1; }

echo "== n8n $version: n8n loads the node and its credentials"
# The owner account, through n8n's own sign-up; its session cookie reads n8n's node and credential types.
password="Ci-$(openssl rand -hex 12)-A1"
body="$(EMAIL=owner@example.com PASSWORD="$password" node -e 'process.stdout.write(JSON.stringify({ email: process.env.EMAIL, firstName: "CI", lastName: "Owner", password: process.env.PASSWORD }))')"
curl -fsS -o /dev/null -c "$jar" -H 'content-type: application/json' -H 'browser-id: n8n-compat' --data-binary @- "$base/rest/owner/setup" <<<"$body"
unset password body
# n8n builds these type files on first request after start, and the first download can end early (curl exit 18), so retry.
for kind in nodes credentials; do
  curl -fsS --retry 5 --retry-all-errors --retry-delay 3 -b "$jar" -H 'browser-id: n8n-compat' -o "$tmp/$kind.json" "$base/types/$kind.json"
done
node -e '
  const fs = require("node:fs");
  const [dir, pkgFile] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
  const nodes = JSON.parse(fs.readFileSync(dir + "/nodes.json", "utf8")).map((n) => n.name);
  const credentials = JSON.parse(fs.readFileSync(dir + "/credentials.json", "utf8")).map((c) => c.name);
  // The names n8n gives them: <package>.<node name>, and each credential class name with a lower-case first letter.
  const wanted = pkg.n8n.nodes.map((f) => pkg.name + "." + f.split("/").pop().replace(/\.node\.js$/, "").replace(/^./, (c) => c.toLowerCase()));
  const wantedCredentials = pkg.n8n.credentials.map((f) => f.split("/").pop().replace(/\.credentials\.js$/, "").replace(/^./, (c) => c.toLowerCase()));
  const missing = [...wanted.filter((n) => !nodes.includes(n)), ...wantedCredentials.filter((c) => !credentials.includes(c))];
  if (missing.length) { console.error("n8n did not load: " + missing.join(", ")); process.exit(1); }
  console.log(`n8n loaded ${wanted.join(", ")} and ${wantedCredentials.length} credentials`);
' "$tmp" packages/n8n-nodes-rpa/package.json
rm -f "$tmp/nodes.json" "$tmp/credentials.json"

echo "== n8n $version: the setup command"
token="$(sed -n 's/^BROWSER_TOKEN=//p' "$env_file")"
RPA_BROWSER_TOKEN="$token" compose exec -T -e RPA_BROWSER_TOKEN n8n \
  node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/ --sample-site --no-api-key
unset token

echo "== n8n $version: the shipped workflows and Hello world"
compose exec -T n8n node --input-type=module - <docker/test/n8n-compat-run.mjs

echo "== n8n $version: what the retention pass of RPA: Operations deletes"
compose exec -T n8n node --input-type=module - <docker/test/n8n-retention-proof.mjs

echo "== n8n $version: approvals in one project, a bot in another, through RPA: Approved steps"
# A member, invited by the owner (no mail is sent: n8n has no SMTP here), has a personal project of their own. The
# answer holds the invitation link with a token: only the member's id is kept, and nothing of it is printed.
member_id="$(curl -fsS -b "$jar" -H 'content-type: application/json' -H 'browser-id: n8n-compat' \
  --data-binary '[{"email":"member@example.com","role":"global:member"}]' "$base/rest/invitations" | node -e '
    let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => {
      const r = JSON.parse(s); const first = (Array.isArray(r) ? r : r.data ?? [])[0];
      if (!first?.user?.id) { console.error(`the invitation made no member: ${String(first?.error ?? "no user in the answer").slice(0, 200)}`); process.exit(1); }
      process.stdout.write(String(first.user.id));
    });')"
MEMBER_ID="$member_id" PHASE=before compose exec -T -e MEMBER_ID -e PHASE n8n node --input-type=module - <docker/test/n8n-compat-tables.mjs

echo "== n8n $version: check layout finds the bot RPA: Approved steps shuts out, and --fix lets it in"
# An API key of the owner's, with every scope n8n gives the owner, made through n8n's own page for it. Kept in a file
# only this user reads and in the environment of the commands that use it; never printed.
scopes="$(curl -fsS -b "$jar" -H 'browser-id: n8n-compat' "$base/rest/api-keys/scopes")"
(
  umask 077
  SCOPES="$scopes" node -e 'const s = JSON.parse(process.env.SCOPES); process.stdout.write(JSON.stringify({ label: "n8n-compat", expiresAt: null, scopes: s.data ?? s }))' \
    | curl -fsS -b "$jar" -H 'content-type: application/json' -H 'browser-id: n8n-compat' --data-binary @- "$base/rest/api-keys" \
    | node -e 'let s = ""; process.stdin.on("data", (c) => { s += c; }).on("end", () => {
        const k = JSON.parse(s).data?.rawApiKey;
        if (typeof k !== "string" || !k) { console.error("n8n made no API key"); process.exit(1); }
        process.stdout.write(k);
      });' >"$tmp/api-key"
)
cli="/home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs"
state="$(compose exec -T n8n cat /home/node/n8n-compat-tables-state.json)"
layout_json() {
  N8N_API_KEY="$(cat "$tmp/api-key")" compose exec -T -e N8N_API_KEY n8n node "$cli" check layout --url http://127.0.0.1:5678 --json >"$tmp/layout.json" || true
}
# What check layout says (--json), against the workflows the first phase made: by code and workflow id.
layout_says() {
  STATE="$state" node -e '
    const fs = require("node:fs");
    const [file, when] = process.argv.slice(1);
    const env = JSON.parse(fs.readFileSync(file, "utf8"));
    const s = JSON.parse(process.env.STATE);
    const found = (code, w) => (env.data?.findings ?? []).some((f) => f.code === code && f.workflow?.id === w.id);
    const fail = (m) => { console.error(`FAIL: check layout ${when}: ${m}`); process.exit(1); };
    if (!env.data?.findings) fail(`no findings in its answer: ${JSON.stringify(env).slice(0, 1500)}`);
    const shutOut = when === "before" ? [s.bot, s.ask] : [];
    for (const w of [s.bot, s.ask, s.here]) if (found("reader_caller_not_listed", w) !== shutOut.includes(w)) fail(`"${w.name}" ${shutOut.includes(w) ? "is not" : "is"} named as shut out by RPA: Approved steps`);
    for (const w of [s.look, s.write]) if (!found("steps_table_direct", w)) fail(`"${w.name}", which uses playwright_steps of the member project itself, is not named`);
    console.log(`tables: check layout ${when} --fix: ${shutOut.length ? shutOut.map((w) => `"${w.name}"`).join(" and ") + " cannot run (not let in by RPA: Approved steps)" : "every workflow that calls RPA: Approved steps may call it"}; the two that use the member project playwright_steps themselves are named`);
  ' "$tmp/layout.json" "$1"
}
layout_json
layout_says before
# --fix asks at a terminal: script(1) gives it one, and types CHANGE.
fix_out="$( { printf 'CHANGE\n'; sleep 15; } | N8N_API_KEY="$(cat "$tmp/api-key")" script -qec \
  "docker compose --project-directory '$root' -f docker-compose.yml --env-file '$env_file' -p '$project' exec -e N8N_API_KEY n8n node '$cli' check layout --url http://127.0.0.1:5678 --fix" /dev/null || true)"
grep -q 'Changed 1, saved as a draft 0, refused 0, failed 0.' <<<"$fix_out" || { echo "FAIL: check layout --fix did not change RPA: Approved steps:" >&2; tr -d '\r' <<<"$fix_out" | tail -40 >&2; exit 1; }
echo "tables: check layout --fix listed the callers to let in, was answered CHANGE, and changed RPA: Approved steps"
layout_json
layout_says after
rm -f "$tmp/api-key" "$tmp/layout.json"
MEMBER_ID="$member_id" PHASE=after compose exec -T -e MEMBER_ID -e PHASE n8n node --input-type=module - <docker/test/n8n-compat-tables.mjs

echo "== n8n $version: the step editor on two copies of the import form"
compose exec -T n8n node --input-type=module - <docker/test/n8n-compat-editor.mjs

echo "== n8n $version: setup --control tests RPA Control with the installed node's own test"
compose exec -T n8n node --input-type=module - <docker/test/n8n-compat-control.mjs

echo "== n8n $version: RPA Queue: queue-key, setup --queue, a workflow adds an item and another claims and completes it"
queue_logs() { compose logs --no-color --tail 40 rpa-queue-init rpa-queue-db rpa-queue >&2 || true; }
queue_id="$(compose ps -q rpa-queue)"
[ -n "$queue_id" ] || { echo "FAIL: the stack started no RPA Queue" >&2; queue_logs; exit 1; }
queue_health() { docker inspect -f '{{.State.Health.Status}}' "$queue_id" 2>/dev/null || true; }
for _ in $(seq 1 60); do
  [ "$(queue_health)" = healthy ] && break
  sleep 2
done
[ "$(queue_health)" = healthy ] || { echo "FAIL: RPA Queue is not healthy (last: $(queue_health)). The logs of its three services:" >&2; queue_logs; exit 1; }
# Only n8n reaches it, on the rpa-queue network: nothing is published on the host.
[ -z "$(docker port "$queue_id")" ] || { echo "FAIL: RPA Queue publishes a port on the host: $(docker port "$queue_id" | tr '\n' ' ')" >&2; exit 1; }
# A client key for a new queue that feeds the browser service, with the stack's browser sessions at once (4, the gate's
# BROWSER_GATE_MAX_SESSIONS): queue-key prints the key alone on stdout, its other lines on stderr (into this log; they
# hold no secret). The key is kept in a variable only, masked on GitHub Actions before anything else uses it, and goes
# from there into the environment of the setup process, as the documented command pipes it there.
queue_name=compat-invoices
queue_key="$(compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key "$queue_name" --feeds browser --limit 4)" || { echo "FAIL: queue-key did not make a key" >&2; queue_logs; exit 1; }
if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$queue_key" ]; then printf '::add-mask::%s\n' "$queue_key"; fi
[[ "$queue_key" =~ ^rpa_ck_[A-Za-z0-9_-]+@rpa-queue$ ]] || { echo "FAIL: queue-key printed no client key bound to rpa-queue" >&2; exit 1; }
queue_secret="${queue_key%@*}"
# The documented command, with the CA certificate rpa-queue-init made, mounted read-only in n8n's container. The setup
# command makes the RPA Queue credential and tests it with the installed node's own test, from n8n's container to
# https://rpa-queue: over TLS, with that authority alone.
status=0
queue_out="$(RPA_QUEUE_KEY="$queue_key" compose exec -T -e RPA_QUEUE_KEY n8n node "$cli" setup --no-api-key --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem 2>&1)" || status=$?
printed=0
case "$queue_out" in *"$queue_secret"*) printed=1 ;; esac
queue_out="${queue_out//"$queue_secret"/[client key]}"
[ "$status" -eq 0 ] || { echo "FAIL: setup --queue exited $status:" >&2; tail -n 40 <<<"$queue_out" >&2; exit 1; }
[ "$printed" -eq 0 ] || { echo "FAIL: setup --queue printed the client key" >&2; exit 1; }
connected="$(grep -m 1 '^RPA Queue is connected (credential ' <<<"$queue_out" || true)"
[ -n "$connected" ] || { echo "FAIL: setup --queue did not say that RPA Queue is connected:" >&2; tail -n 40 <<<"$queue_out" >&2; exit 1; }
echo "RPA Queue: $connected"
# Two workflows with the installed node, on that credential: one adds an item, the other claims and completes it.
COMPAT_QUEUE="$queue_name" compose exec -T -e COMPAT_QUEUE n8n node --input-type=module - <docker/test/n8n-compat-queue.mjs || { queue_logs; exit 1; }
# The key is in no log of the stack: n8n's (the setup command, the two runs), RPA Queue's and its database's. Into a
# file first, read by grep whole (a pipe into grep -q could end the reader early and hide a match).
compose logs --no-color n8n rpa-queue-init rpa-queue-db rpa-queue >"$tmp/stack.log" 2>&1 || true
leaked=0
grep -qF -- "$queue_secret" "$tmp/stack.log" && leaked=1
rm -f "$tmp/stack.log"
[ "$leaked" -eq 0 ] || { echo "FAIL: the client key is in the log of n8n or of RPA Queue" >&2; exit 1; }
echo "RPA Queue: the client key is in no log of n8n, RPA Queue or its database"
unset queue_key queue_secret queue_out connected printed leaked
# The browser service and the sample site have no path to RPA Queue: not by its name (they are on no network of its)
# and not by any of its addresses. Each tries every one at once, 3 seconds at most, and prints what answered.
queue_addresses="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$queue_id")"
for from in browser sandbox; do
  # shellcheck disable=SC2086 # one argument per address
  reached="$(compose exec -T "$from" node -e '
    const net = require("node:net");
    const tries = process.argv.slice(1).map((host) => new Promise((done) => {
      const s = net.connect({ host, port: 443 });
      const end = (ok) => { s.destroy(); done(ok ? host : ""); };
      s.setTimeout(3000, () => end(false));
      s.on("connect", () => end(true));
      s.on("error", () => end(false));
    }));
    Promise.all(tries).then((r) => console.log(r.filter(Boolean).join(" ") || "none"));
  ' rpa-queue $queue_addresses)" || { echo "FAIL: could not try RPA Queue from the $from container" >&2; exit 1; }
  [ "$reached" = none ] || { echo "FAIL: the $from container reaches RPA Queue on 443 at: $reached" >&2; exit 1; }
done
echo "RPA Queue: the browser and the sample site reach rpa-queue:443 neither by name nor at $(wc -w <<<"$queue_addresses" | tr -d ' ') address(es)"

echo "== n8n $version: passed"
