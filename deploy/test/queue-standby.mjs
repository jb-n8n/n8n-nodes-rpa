// n8n's own RPA Queue client against RPA Queue's two replicas behind its Service, run in a pod of the kind cluster
// (deploy/test/kind-e2e.sh) by the RPA Control image's Node, with n8n's labels. Beside this file: the node package's
// control.js, queue-client.js and config.js, compiled from packages/n8n-nodes-rpa/nodes/Playwright as the package
// builds them (CommonJS), and RPA Queue's protocol module (messages.mjs, limits.mjs, errors.mjs, resumable.mjs) as the
// package ships it in dist/control. So the requests are the RPA node's own (send, the wait for a leader, the add, the
// claim and the complete of its operations), not a client of the test's own.
//
// kube-proxy gives each new connection to either pod, and the node opens one per request, so about half of the first
// tries reach the replica that does not lead (503 not_leader), at any time, with no takeover. Checks, one line each,
// "ok <check> ..." or "fail <check> ...", exit 1 on the first failure:
//   spread    RPA_E2E_SAMPLES (60) GETs of the review list through send(), one try each: the replica that does not lead
//             answered between a fifth and four fifths of them (both pods are endpoints; anything else is no test).
//   rounds    RPA_E2E_ROUNDS (150) rounds by two claimers at once, each an Add Queue Items of one item, a Get Next
//             Queue Item and a Complete Queue Item as done: none fails.
//   add time  the 90th percentile of an add's time is under RPA_E2E_ADD_P90_MS (750 ms). The first three tries after
//             not_leader wait 0 to 20 ms, the fourth 250 to 375 ms, so an add above 750 ms met at least four
//             not_leader in a row, or a slow handshake after each (one in 16 adds meets four): fewer than one add in ten.
//   large add RPA_E2E_LARGE_ADDS (24) adds of 5 items of 200 KiB (about 1 MiB), which the replica that does not lead
//             answers before it reads the body: every one is added, and each item is claimed and completed after.
// None of the 450 calls fails by chance: a call reaches the leader backoff only after 12 not_leader in a row, and
// about 17 tries fit in its 15 s, so under 1 call in 100,000 ends without a leader (under 1 run in 200 of this test).
//
// Env: RPA_E2E_QUEUE_URL, RPA_E2E_QUEUE (a queue the key names, empty, at most 2 in progress), RPA_E2E_KEY_FILE
// (rpa_ck_...@host, as queue-key prints it), RPA_E2E_CA_FILE. The key is read from its file and never printed; the
// node's messages never hold it.
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const control = require('./control.js');
const queues = require('./queue-client.js');

const ROUNDS = Number(process.env.RPA_E2E_ROUNDS || 150);
const SAMPLES = Number(process.env.RPA_E2E_SAMPLES || 60);
const ADD_P90_MS = Number(process.env.RPA_E2E_ADD_P90_MS || 750);
const LARGE_ADDS = Number(process.env.RPA_E2E_LARGE_ADDS || 24);
const CLAIMERS = 2;
const queue = process.env.RPA_E2E_QUEUE;

function step(name, ok, detail) {
  console.log(`${ok ? 'ok' : 'fail'} ${name}${detail ? ` ${detail}` : ''}`);
  if (!ok) process.exit(1);
}
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const ms = (v) => `${Math.round(v)} ms`;

let client;
try {
  // The protocol module beside this file, as the node loads it from dist/control.
  const protocol = await control.loadControlProtocol(new URL('./', import.meta.url).href);
  const credential = {
    url: process.env.RPA_E2E_QUEUE_URL,
    clientKey: readFileSync(process.env.RPA_E2E_KEY_FILE, 'utf8').trim(),
    ca: readFileSync(process.env.RPA_E2E_CA_FILE, 'utf8'),
  };
  client = { endpoint: control.rpaControlConfig(credential, protocol, control.RPA_QUEUE), protocol };
} catch (error) {
  step('setup', false, error instanceof Error ? error.message : String(error));
}
const { endpoint, protocol } = client;

// spread: one try each, straight through send(), as the node's requests go.
const pinned = control.pinnedLookup((host) => lookup(host));
let standby = 0;
for (let i = 0; i < SAMPLES; i++) {
  let answer;
  try {
    answer = await control.send(endpoint, { method: 'GET', path: protocol.paths.review, headers: { Authorization: `Bearer ${endpoint.clientKey}` }, timeoutMs: 10_000, lookup: pinned });
  } catch (error) {
    step('spread', false, `request ${i + 1}: ${error?.code ?? 'error'}`);
  }
  const code = control.codeOf(answer.body, protocol);
  if (answer.status === 503 && code === 'not_leader') standby++;
  else if (answer.status !== 200) step('spread', false, `request ${i + 1} answered ${answer.status} ${code ?? ''}`.trim());
}
step('spread', standby >= SAMPLES / 5 && standby <= (SAMPLES * 4) / 5, `${standby} of ${SAMPLES} first tries reached the replica that does not lead`);

// rounds: the node's operations, two claimers at once (the queue lets 2 be in progress).
const adds = [];
const claims = [];
const completes = [];
let next = 0;
async function claimer(w) {
  const watcher = `kind-e2e-standby-${w}`;
  while (next < ROUNDS) {
    const n = next++;
    let t = performance.now();
    await queues.addQueueItems(client, queue, [{ reference: `kind-e2e-standby-${n}`, payload: { n } }]);
    adds.push(performance.now() - t);
    t = performance.now();
    const items = await queues.claimQueueItems(client, queue, { max: 1, waitMs: 10_000, lockSeconds: 60, watcher, limit: 1 });
    claims.push(performance.now() - t);
    if (items.length !== 1 || typeof items[0].lockToken !== 'string') throw new Error(`round ${n}: the claim gave ${items.length} items`);
    t = performance.now();
    const state = await queues.completeQueueItem(client, items[0].id, { lockToken: items[0].lockToken, outcome: 'done' });
    completes.push(performance.now() - t);
    if (state.status !== 'done') throw new Error(`round ${n}: the complete left the item ${state.status}`);
  }
}
const started = performance.now();
try {
  await Promise.all(Array.from({ length: CLAIMERS }, (_, w) => claimer(w)));
} catch (error) {
  const code = typeof error?.code === 'string' ? `${error.code}: ` : '';
  step('rounds', false, `after ${adds.length} adds, ${claims.length} claims and ${completes.length} completes: ${code}${error instanceof Error ? error.message : String(error)}`);
}
step('rounds', true, `${ROUNDS} adds, claims and completes by ${CLAIMERS} claimers in ${ms(performance.now() - started)}, none failed`);
const times = (label, values) => `${label} p50 ${ms(percentile(values, 50))} p90 ${ms(percentile(values, 90))} max ${ms(Math.max(...values))}`;
console.log(`times: ${times('add', adds)}; ${times('claim', claims)}; ${times('complete', completes)}`);
step('add time', percentile(adds, 90) < ADD_P90_MS, `p90 ${ms(percentile(adds, 90))} (the bound: ${ADD_P90_MS} ms)`);

// large add: an add of about 1 MiB (five items of 200 KiB, each under the queue's payload limit). RPA Queue's replica that
// does not lead answers 503 not_leader without reading the body, so the node must see that answer, and not a broken
// connection, and ask again. About half of the first tries reach it, so LARGE_ADDS adds leave under one run in ten
// million with none that did. Each item is claimed and completed afterwards, so the queue is left as it was.
const blob = 'x'.repeat(200 * 1024);
let largeAdded = 0;
for (let i = 0; i < LARGE_ADDS; i++) {
  const items = Array.from({ length: 5 }, (_, k) => ({ reference: `kind-e2e-standby-large-${i}-${k}`, payload: { i, k, blob } }));
  let result;
  try {
    result = await queues.addQueueItems(client, queue, items);
  } catch (error) {
    step('large add', false, `add ${i + 1} after ${largeAdded} added: ${typeof error?.code === 'string' ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}`);
  }
  if (result.added.length !== items.length) step('large add', false, `add ${i + 1} added ${result.added.length} of ${items.length} items`);
  largeAdded++;
}
for (let left = LARGE_ADDS * 5; left > 0; left--) {
  const claimed = await queues.claimQueueItems(client, queue, { max: 1, waitMs: 10_000, lockSeconds: 60, watcher: 'kind-e2e-standby-0', limit: 1 });
  if (claimed.length !== 1 || typeof claimed[0].lockToken !== 'string') step('large add', false, `${left} items were left, the claim gave ${claimed.length}`);
  await queues.completeQueueItem(client, claimed[0].id, { lockToken: claimed[0].lockToken, outcome: 'done' });
}
step('large add', true, `${LARGE_ADDS} adds of 5 items of 200 KiB each were added, claimed and completed`);
