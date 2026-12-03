// How many workers wait for a machine on RPA Control (rpa_control_runs_waiting of /metrics on the admin listener), for
// the end-to-end test (deploy/test/control-e2e.sh): run inside the control container, where the admin listener is
// (127.0.0.1:8081, on no network), with `docker compose exec -T control node --input-type=module -` and this file on
// stdin. /metrics needs no key. The admin command line (entrypoint.sh control) does everything else the test asks of
// the admin API. Prints the number.
const r = await fetch('http://127.0.0.1:8081/metrics').catch((err) => {
  process.stderr.write(`control-e2e-waiting: GET /metrics: no answer (${err.cause?.code ?? err.message})\n`);
  process.exit(1);
});
const m = /^rpa_control_runs_waiting (\d+)$/m.exec(await r.text());
if (!r.ok || !m) {
  process.stderr.write(`control-e2e-waiting: GET /metrics: HTTP ${r.status}, no rpa_control_runs_waiting\n`);
  process.exit(1);
}
process.stdout.write(`${m[1]}\n`);
