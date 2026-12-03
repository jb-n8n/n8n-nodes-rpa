// One number from /metrics on RPA Control's admin listener, for the end-to-end test (deploy/test/control-e2e.sh): by
// default rpa_control_runs_waiting (how many workers wait for a machine), or the metric named as the argument
// (rpa_control_leader: 1 on the replica that leads). Run inside a control container, where the admin listener is
// (127.0.0.1:8081, on no network), with `docker compose exec -T control node --input-type=module - [metric]` and this
// file on stdin. /metrics needs no key, and each replica answers its own (it is not passed on to the leader). The admin
// command line (entrypoint.sh control) does everything else the test asks of the admin API. Prints the number.
const metric = process.argv[2] ?? 'rpa_control_runs_waiting';
if (!/^rpa_control_[a-z_]+$/.test(metric)) {
  process.stderr.write('control-e2e-waiting: the argument must be an rpa_control_ metric name\n');
  process.exit(2);
}
const r = await fetch('http://127.0.0.1:8081/metrics').catch((err) => {
  process.stderr.write(`control-e2e-waiting: GET /metrics: no answer (${err.cause?.code ?? err.message})\n`);
  process.exit(1);
});
const m = new RegExp(`^${metric} (\\d+)$`, 'm').exec(await r.text());
if (!r.ok || !m) {
  process.stderr.write(`control-e2e-waiting: GET /metrics: HTTP ${r.status}, no ${metric}\n`);
  process.exit(1);
}
process.stdout.write(`${m[1]}\n`);
