// The RPA Queue client of deploy/test/kind-e2e.sh, run in a pod of the kind cluster by the RPA Control image's Node.
//
// RPA_E2E_MODE=queue (the default), in a pod with n8n's labels: over HTTPS to RPA_E2E_QUEUE_URL, trusting only the test
// CA (RPA_E2E_CA_FILE), with the client key `queue-key` made (RPA_E2E_KEY_FILE, rpa_ck_...@host; the bearer is the part
// before the @), it adds an item to the queue RPA_E2E_QUEUE, claims it and completes it as done. Then it asks for two
// of RPA Control's machine paths, which RPA Queue answers as paths that do not exist (404 not_found). One line per step,
// "ok <step> ..." or "fail <step> <reason>"; exit 1 on the first failure. A replica that does not lead answers 503
// not_leader, and the Service may send a request to it: each request is tried again then, as n8n does.
//
// RPA_E2E_MODE=reach: a TCP connection to each host:port of RPA_E2E_TARGETS (comma-separated), one line each,
// "reached <target>" or "blocked <target> <reason>", for the NetworkPolicy check. Always exit 0.
//
// The key is read from its file and never printed.
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { connect } from 'node:net';

const mode = process.env.RPA_E2E_MODE || 'queue';

if (mode === 'reach') {
  const reach = (target) => new Promise((resolve) => {
    const [host, port] = target.split(':');
    const socket = connect({ host, port: Number(port) });
    const done = (line) => { socket.destroy(); resolve(line); };
    socket.setTimeout(5000, () => done(`blocked ${target} timeout`));
    socket.once('connect', () => done(`reached ${target}`));
    socket.once('error', (err) => done(`blocked ${target} ${err.code ?? err.message}`));
  });
  for (const target of (process.env.RPA_E2E_TARGETS ?? '').split(',').filter(Boolean)) console.log(await reach(target));
  process.exit(0);
}

const url = new URL(process.env.RPA_E2E_QUEUE_URL);
const ca = readFileSync(process.env.RPA_E2E_CA_FILE);
const key = readFileSync(process.env.RPA_E2E_KEY_FILE, 'utf8').trim().split('@')[0];
const queue = process.env.RPA_E2E_QUEUE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function once(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request({
      host: url.hostname, port: url.port || 443, servername: url.hostname, ca, method, path,
      headers: { Authorization: `Bearer ${key}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) },
      timeout: 20_000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

/** A request, tried again (up to a minute) on 503 not_leader and on a connection that fails. */
async function call(method, path, body) {
  let last = '';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const answer = await once(method, path, body);
      if (answer.status !== 503) return answer;
      last = `503 ${answer.json?.error ?? ''}`;
    } catch (err) {
      last = err.code ?? err.message;
    }
    await sleep(1000);
  }
  throw new Error(`no answer but ${last}`);
}

function step(name, ok, detail) {
  if (!ok) {
    console.log(`fail ${name} ${detail}`);
    process.exit(1);
  }
  console.log(`ok ${name}${detail ? ` ${detail}` : ''}`);
}

try {
  const add = await call('POST', `/v1/queues/${queue}/items`, { items: [{ reference: 'kind-e2e-1', payload: { n: 1 } }] });
  const id = add.json?.added?.[0]?.id;
  step('add', add.status === 200 && typeof id === 'string', `${add.status} ${add.json?.error ?? ''}`.trim());

  const claim = await call('POST', `/v1/queues/${queue}/next`, { max: 1, waitMs: 5000, lockSeconds: 60, watcher: 'kind-e2e', limit: 1 });
  const item = claim.json?.items?.[0];
  step('claim', claim.status === 200 && item?.id === id && typeof item?.lockToken === 'string', `${claim.status} ${claim.json?.error ?? `${claim.json?.items?.length ?? 0} item(s)`}`);

  const complete = await call('POST', `/v1/items/${id}/complete`, { lockToken: item.lockToken, outcome: 'done' });
  step('complete', complete.status === 200 && complete.json?.status === 'done', `${complete.status} ${complete.json?.error ?? complete.json?.status ?? ''}`.trim());

  for (const path of ['/v1/connect', '/v1/machines']) {
    const answer = await call('GET', path);
    step(`absent ${path}`, answer.status === 404 && answer.json?.error === 'not_found', `${answer.status} ${answer.json?.error ?? ''}`.trim());
  }
} catch (err) {
  console.log(`fail request ${err.message}`);
  process.exit(1);
}
