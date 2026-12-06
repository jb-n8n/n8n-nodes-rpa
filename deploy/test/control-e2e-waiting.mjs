// One number from /metrics on RPA Control's admin listener, for the end-to-end test (deploy/test/control-e2e.sh): by
// default rpa_control_runs_waiting (how many workers wait for a machine: the sum over the pools it shows one sample
// for), or the metric named as the argument (rpa_control_leader: 1 on the replica that leads). Run inside a control container, where the admin listener is
// (127.0.0.1:8081, on no network), with `docker compose exec -T control node --input-type=module - [metric]` and this
// file on stdin. /metrics asks for the metrics token: this reads it from the file the container's
// RPA_CONTROL_METRICS_TOKEN_FILE names (the test made it) and sends it, never on a command line or in the output. Each
// replica answers its own (it is not passed on to the leader). The admin command line (entrypoint.sh control) does
// everything else the test asks of the admin API. Prints the number.
import { readFileSync } from 'node:fs';

const metric = process.argv[2] ?? 'rpa_control_runs_waiting';
if (!/^rpa_control_[a-z_]+$/.test(metric)) {
  process.stderr.write('control-e2e-waiting: the argument must be an rpa_control_ metric name\n');
  process.exit(2);
}
let token;
try {
  token = readFileSync(process.env.RPA_CONTROL_METRICS_TOKEN_FILE ?? '', 'utf8').split('\n')[0].trim();
} catch {
  token = '';
}
if (token === '') {
  process.stderr.write('control-e2e-waiting: no metrics token: RPA_CONTROL_METRICS_TOKEN_FILE names no readable file\n');
  process.exit(1);
}
const r = await fetch('http://127.0.0.1:8081/metrics', { headers: { authorization: `Bearer ${token}` } }).catch((err) => {
  process.stderr.write(`control-e2e-waiting: GET /metrics: no answer (${err.cause?.code ?? err.message})\n`);
  process.exit(1);
});
const text = await r.text();
// Every sample of the metric, with or without labels: the numbers add up (the series by pool give the total).
const samples = [...text.matchAll(new RegExp(`^${metric}(?:\\{[^}]*\\})? (\\d+)$`, 'gm'))].map((m) => Number(m[1]));
// A series with no sample yet (no pool enrolled) counts 0, as long as the scrape names it.
const named = new RegExp(`^# TYPE ${metric} `, 'm').test(text);
if (!r.ok || (samples.length === 0 && !named)) {
  process.stderr.write(`control-e2e-waiting: GET /metrics: HTTP ${r.status}, no ${metric}\n`);
  process.exit(1);
}
process.stdout.write(`${samples.reduce((a, b) => a + b, 0)}\n`);
