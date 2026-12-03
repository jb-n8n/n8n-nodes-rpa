// RPA Control's admin API for the end-to-end test (deploy/test/control-e2e.sh), run inside the control container, where
// the admin listener is (127.0.0.1:8081, on no network): `docker compose exec -T control node --input-type=module -
// <command> ...` with this file on stdin. The admin key is read from the mounted secrets folder, never from an argument.
//
//   token <pool> <uses>         POST /v1/admin/tokens: prints the answer, which holds the token (redirect it to a file)
//   client-key <name> <pool>    POST /v1/admin/client-keys: prints the answer, which holds the key (redirect it to a file)
//   machines                    GET /v1/admin/machines: prints the list (no secret in it)
//   revoke <name>               POST /v1/admin/machines/<name>/revoke: prints the machine
//   waiting                     the number of workers waiting for a machine (rpa_control_runs_waiting in /metrics)
//
// A refusal prints the status and the error code only, never a body.
import { readFileSync } from 'node:fs';

const ADMIN = 'http://127.0.0.1:8081';
const KEY_FILE = '/run/secrets/rpa-control/admin_key';
const [command, ...args] = process.argv.slice(2);

function stop(line) {
  process.stderr.write(`control-e2e-admin: ${line}\n`);
  process.exit(1);
}

async function call(method, path, body) {
  let key;
  try {
    key = readFileSync(KEY_FILE, 'utf8').trim();
  } catch (err) {
    stop(`the admin key file could not be read (${err.code ?? 'error'})`);
  }
  let r;
  try {
    r = await fetch(`${ADMIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    stop(`${method} ${path}: no answer from the admin listener (${err.cause?.code ?? err.message})`);
  }
  const text = await r.text();
  if (!r.ok) {
    let code = 'no error code';
    try {
      code = JSON.parse(text).error ?? code;
    } catch {
      // not an error body
    }
    stop(`${method} ${path}: HTTP ${r.status} ${String(code).slice(0, 64)}`);
  }
  return text;
}

switch (command) {
  case 'token':
    process.stdout.write(await call('POST', '/v1/admin/tokens', { pool: args[0], uses: Number(args[1]), hours: 1 }));
    break;
  case 'client-key':
    process.stdout.write(await call('POST', '/v1/admin/client-keys', { name: args[0], pools: [args[1]], queues: [] }));
    break;
  case 'machines':
    process.stdout.write(await call('GET', '/v1/admin/machines'));
    break;
  case 'revoke':
    process.stdout.write(await call('POST', `/v1/admin/machines/${encodeURIComponent(args[0])}/revoke`));
    break;
  case 'waiting': {
    // /metrics needs no key: it is on the admin listener, which only this container reaches.
    const r = await fetch(`${ADMIN}/metrics`).catch((err) => stop(`GET /metrics: no answer (${err.cause?.code ?? err.message})`));
    const text = await r.text();
    const m = /^rpa_control_runs_waiting (\d+)$/m.exec(text);
    if (!r.ok || !m) stop(`GET /metrics: HTTP ${r.status}, no rpa_control_runs_waiting`);
    process.stdout.write(`${m[1]}\n`);
    break;
  }
  default:
    stop(`unknown command ${String(command).slice(0, 40)}: token, client-key, machines, revoke or waiting`);
}
