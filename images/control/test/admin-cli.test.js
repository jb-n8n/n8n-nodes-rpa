// The admin command line inside the image (src/admin-cli.mjs): it reads the service's own settings, sends the admin key
// from RPA_CONTROL_ADMIN_KEY_FILE to the admin listener on the container's loopback, prints a token or client key once,
// and refuses a key or token typed on the command line before it sends anything. A stand-in fetch answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchesFormat, secretHash } from '../protocol/messages.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { adminOrigin, NOT_LEADER_TEXT, runAdminCli, USAGE } from '../src/admin-cli.mjs';
import { ADMIN_MESSAGES } from '../src/admin.mjs';
import { CLIENT_KEY_ERRORS } from '../src/client-keys.mjs';
import { STATE_TEXTS } from '../src/pool-read.mjs';
import { TARGET_TEXTS } from '../src/targets.mjs';
import { TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const TOKEN = issueSecret('enrollmentToken').secret;
const CLIENT_KEY = issueSecret('clientKey').secret;
/** Made-up values in the forms of the metrics token and the health token (rpa_mt_ / rpa_ht_ and 43 base64url characters). */
const METRICS_TOKEN = `rpa_mt_${'made-up-metrics-token-'.padEnd(43, 'm')}`;
const HEALTH_TOKEN = `rpa_ht_${'made-up-health-token-'.padEnd(43, 'h')}`;
const FILES = {
  '/run/secrets/db-url': `postgres://rpa_control_app:${TEST_PASSWORD}@127.0.0.1:1/rpa_control`,
  '/run/secrets/admin-key': `${ADMIN_KEY}\n`,
};
const ENV = {
  RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com',
  RPA_CONTROL_DATABASE_URL_FILE: '/run/secrets/db-url',
  RPA_CONTROL_ADMIN_KEY_FILE: '/run/secrets/admin-key',
  RPA_CONTROL_ADMIN_KEY_EXPIRES: '2999-01-01T00:00:00Z',
};

/** Runs the command line with a stand-in fetch that answers `answer(request)`; returns the code, output and requests. */
async function cli(argv, { env = ENV, answer = () => ({ status: 500, body: {} }) } = {}) {
  const sent = [];
  const read = [];
  let out = '';
  let err = '';
  const fetchImpl = async (url, init) => {
    const r = { url, method: init.method, authorization: init.headers.Authorization, body: init.body === undefined ? undefined : JSON.parse(init.body), redirect: init.redirect };
    sent.push(r);
    const a = answer(r);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } });
  };
  const readFile = (p) => {
    read.push(p);
    return FILES[p];
  };
  const code = await runAdminCli(argv, { env, readFile, out: (s) => (out += `${s}\n`), err: (s) => (err += `${s}\n`), fetchImpl });
  return { code, out, err, sent, read };
}
const count = (text, part) => text.split(part).length - 1;

test('token: sends the admin key from its file to the admin listener on the loopback, and prints the token once', async () => {
  const answer = () => ({ status: 201, body: { id: 't-1', pool: 'finance', uses: 5, expiresAt: '2026-12-04T00:00:00.000Z', token: TOKEN } });
  const r = await cli(['token', '--pool', 'finance', '--uses', '5'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/tokens', method: 'POST', authorization: `Bearer ${ADMIN_KEY}`, body: { pool: 'finance', uses: 5 }, redirect: 'manual' }]);
  assert.equal(count(r.out, TOKEN), 1);
  assert.ok(!(r.out + r.err).includes(ADMIN_KEY), 'the admin key is never printed');
  const j = await cli(['token', '--pool', 'finance', '--hours', '48', '--json'], { answer });
  assert.equal(JSON.parse(j.out).token, TOKEN);
  assert.deepEqual(j.sent[0].body, { pool: 'finance', hours: 48 });
});

test('key create: prints the bound client key once, for the RPA Control credential in n8n', async () => {
  const bound = `${CLIENT_KEY}@rpa.example.com`;
  const r = await cli(['key', 'create', '--pools', 'finance,hr', '--queues', 'invoices'], {
    answer: () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools: ['finance', 'hr'], queues: ['invoices'], expiresAt: null, clientKey: bound } }),
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent[0].body, { name: 'n8n', pools: ['finance', 'hr'], queues: ['invoices'] });
  assert.equal(count(r.out, bound), 1);
  assert.match(r.out, /^Client key n8n for pools finance, hr and queues invoices\. Shown this once;/);
});

test('key create names what the key reaches, as key list does: its pools, its queues, or both', async () => {
  const made = (pools, queues) => () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools, queues, expiresAt: null, clientKey: `${CLIENT_KEY}@rpa.example.com` } });
  const pools = await cli(['key', 'create', '--pools', 'erp'], { answer: made(['erp'], []) });
  assert.match(pools.out, /^Client key n8n for pools erp\. Shown this once; paste it into the RPA Control credential in n8n:$/m);
  const queues = await cli(['key', 'create', '--queues', 'invoices,orders'], { answer: made([], ['invoices', 'orders']) });
  assert.match(queues.out, /^Client key n8n for queues invoices, orders\. Shown this once;/m);
  assert.doesNotMatch(queues.out, /pools/, 'no empty pool list');
});

test('key create --audit: an audit key, with no pools or queues, printed once for the instance policy; listed as such', async () => {
  const bound = `${CLIENT_KEY}@rpa.example.com`;
  const answer = () => ({ status: 201, body: { id: 'k-2', name: 'n8n-audit', pools: [], queues: [], audit: true, expiresAt: null, clientKey: bound } });
  const r = await cli(['key', 'create', '--audit'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent[0].body, { name: 'n8n-audit', pools: [], queues: [], audit: true });
  assert.equal(count(r.out, bound), 1);
  assert.match(r.out, /audit\.clientKeyFile/);
  assert.deepEqual((await cli(['key', 'create', '--audit', '--name', 'siem', '--expires', '2027-06-30'], { answer })).sent[0].body, { name: 'siem', pools: [], queues: [], audit: true, expiresAt: '2027-06-30T00:00:00.000Z' });
  for (const argv of [['key', 'create', '--audit', '--pools', 'finance'], ['key', 'create', '--audit', '--queues', 'q']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, []);
  }
  const listed = await cli(['key', 'list'], { answer: () => ({ status: 200, body: { clientKeys: [{ id: 'k-2', name: 'n8n-audit', pools: [], queues: [], audit: true, expiresAt: null, revokedAt: null }] } }) });
  assert.match(listed.out, /^k-2  n8n-audit  audit events only  active$/m);
});

test('key create --read-only: a read-only key for pools and no queue, printed once for the tool that reads them; listed as such', async () => {
  const bound = `${CLIENT_KEY}@rpa.example.com`;
  const answer = () => ({ status: 201, body: { id: 'k-3', name: 'read-only', pools: ['finance', 'hr'], queues: [], audit: false, readOnly: true, expiresAt: null, clientKey: bound } });
  const r = await cli(['key', 'create', '--read-only', '--pools', 'finance,hr'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent[0].body, { name: 'read-only', pools: ['finance', 'hr'], queues: [], readOnly: true });
  assert.equal(count(r.out, bound), 1);
  assert.match(r.out, /^Read-only key read-only for pools finance, hr: it reads their machines and capacity \(GET \/v1\/machines, GET \/v1\/pools\) and nothing else\. Shown this once;/);
  assert.deepEqual((await cli(['key', 'create', '--read-only', '--pools', 'finance', '--name', 'scaler', '--expires', '2027-06-30'], { answer })).sent[0].body, { name: 'scaler', pools: ['finance'], queues: [], readOnly: true, expiresAt: '2027-06-30T00:00:00.000Z' });
  for (const argv of [['key', 'create', '--read-only'], ['key', 'create', '--read-only', '--queues', 'q'], ['key', 'create', '--read-only', '--pools', 'finance', '--queues', 'q'], ['key', 'create', '--read-only', '--audit', '--pools', 'finance']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, []);
  }
  // An answer that is not a read-only key (a replica of an older version leads, and made a key for the pools): the key
  // is not shown, also with --json.
  const older = () => ({ status: 201, body: { id: 'k-4', name: 'read-only', pools: ['finance'], queues: [], audit: false, expiresAt: null, clientKey: bound } });
  for (const extra of [[], ['--json']]) {
    const refused = await cli(['key', 'create', '--read-only', '--pools', 'finance', ...extra], { answer: older });
    assert.equal(refused.code, 2, extra.join(' '));
    assert.equal(refused.out, '');
    assert.ok(!refused.err.includes(CLIENT_KEY), 'the key is not shown');
    assert.match(refused.err, /not read-only, so it is not shown/);
  }
  const listed = await cli(['key', 'list'], { answer: () => ({ status: 200, body: { clientKeys: [{ id: 'k-3', name: 'scaler', pools: ['finance', 'hr'], queues: [], audit: false, readOnly: true, expiresAt: null, revokedAt: null }] } }) });
  assert.match(listed.out, /^k-3  scaler  pools finance,hr  read-only  active$/m);
  assert.match(USAGE, /^ {2}key create --read-only --pools <a,b> \[--name <name>\] \[--expires <time>\]$/m);
});

test('queue create: the queue name and what it feeds, on the admin API, and how a client key reaches it', async () => {
  const made = { name: 'invoices', createdAt: '2026-12-03T09:00:00.000Z', feeds: 'browser', limit: 4 };
  const answer = () => ({ status: 201, body: made });
  const r = await cli(['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '4'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/queues', method: 'POST', authorization: `Bearer ${ADMIN_KEY}`, body: { name: 'invoices', feeds: 'browser', limit: 4 }, redirect: 'manual' }]);
  assert.equal(r.out, 'Work queue invoices is made; it feeds browser, which takes 4 runs at once. A client key reaches it once it names it: control key create --queues invoices\n');
  assert.deepEqual(JSON.parse((await cli(['queue', 'create', 'invoices', '--feeds', 'browser', '--json'], { answer })).out), made);
  // Without --limit: the limit set for what it feeds is kept.
  assert.deepEqual((await cli(['queue', 'create', 'orders', '--feeds', 'pool:finance'], { answer })).sent[0].body, { name: 'orders', feeds: 'pool:finance' });
  for (const argv of [['queue', 'create'], ['queue', 'create', 'invoices'], ['queue', 'create', '-bad', '--feeds', 'browser'], ['queue', 'create', 'in voices', '--feeds', 'browser'],
    ['queue', 'create', 'a', 'b', '--feeds', 'browser'], ['queue', 'list'], ['queue', 'create', 'invoices', '--feeds', 'Browser'], ['queue', 'create', 'invoices', '--feeds', 'pool:'],
    ['queue', 'create', 'invoices', '--feeds', 'pool:fi nance'], ['queue', 'create', 'invoices', '--feeds', 'windows'], ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '0'],
    ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '10001'], ['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '2.5'], ['queue', 'create', 'invoices', '--feeds']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, [], argv.join(' '));
  }
  assert.match((await cli(['queue', 'create', 'x'.repeat(64), '--feeds', 'browser'], { answer })).err, /a queue name is 1 to 63 of A-Z a-z 0-9 \. _ -/);
  assert.equal((await cli(['queue', 'create', 'invoices'], { answer })).err, 'queue create needs --feeds: browser (the browser service) or pool:<name> (a Windows pool, by its name in RPA Control)\n');
  assert.equal((await cli(['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '0'], { answer })).err, '--limit must be a whole number from 1 to 10000: the most runs at once.\n');
  const taken = await cli(['queue', 'create', 'invoices', '--feeds', 'browser'], { answer: () => ({ status: 409, body: { error: 'name_taken', message: 'That name is taken.' } }) });
  assert.equal(taken.code, 2);
  assert.match(taken.err, /^RPA Control refused: name_taken/);
  // The service's sentences: the first queue for a thing needs a limit (said with this command's flag), and a limit that differs is refused.
  const needed = await cli(['queue', 'create', 'invoices', '--feeds', 'pool:finance'], { answer: () => ({ status: 400, body: { error: 'limit_needed', message: TARGET_TEXTS.limitNeeded('pool:finance', 'limit') } }) });
  assert.equal(needed.code, 2);
  assert.equal(needed.err, 'Nothing feeds pool:finance yet, so --limit <n> must come with it: the most runs at once, a whole number from 1 to 10000.\n');
  const differs = await cli(['queue', 'create', 'invoices', '--feeds', 'browser', '--limit', '9'], { answer: () => ({ status: 409, body: { error: 'limit_differs', message: TARGET_TEXTS.limitDiffers('browser', 4) } }) });
  assert.equal(differs.code, 2);
  assert.equal(differs.err, 'browser takes 4 runs at once already: a new queue keeps that, and feeds set changes it.\n');
});

test('feeds list and feeds set: what the queues feed, the most runs at once, in progress and ready, on the admin API', async () => {
  const listed = { feeds: [
    { feeds: 'browser', limit: 4, inProgress: 3, ready: 12, queues: ['invoices', 'orders'], setAt: '2026-12-05T09:00:00.000Z', setBy: 'admin-key', followed: false, machinesOnline: null, mayRunNow: 4 },
    { feeds: 'pool:finance', limit: 2, inProgress: 0, ready: 0, queues: [], setAt: '2026-12-05T09:00:00.000Z', setBy: 'admin-key', followed: true, machinesOnline: 1, mayRunNow: 1, state: 'answered' },
    { feeds: 'pool:hr', limit: 3, inProgress: 1, ready: 5, queues: ['payroll'], setAt: '2026-12-05T09:00:00.000Z', setBy: 'admin-key', followed: true, machinesOnline: null, mayRunNow: 0, state: 'refused', stateText: STATE_TEXTS.refused },
  ] };
  const list = await cli(['feeds', 'list'], { answer: () => ({ status: 200, body: listed }) });
  assert.equal(list.code, 0);
  assert.deepEqual(list.sent.map((q) => [q.method, q.url]), [['GET', 'http://127.0.0.1:8081/v1/admin/feeds']]);
  assert.equal(list.out, [
    'FEEDS  RUNS AT ONCE  IN PROGRESS  READY  QUEUES  MAY RUN NOW  MACHINES ONLINE',
    'browser  4  3  12  invoices,orders  4  -',
    'pool:finance  2  0  0  -  1  1',
    'pool:hr  3  1  5  payroll  0  -',
    '',
    `pool:hr: ${STATE_TEXTS.refused}`,
  ].join('\n') + '\n');
  assert.match(list.out, /pool:hr: RPA Control refused the key in RPA_QUEUE_CONTROL_KEY_FILE: nothing is handed out to this pool/);
  // An answer without the fields of what may run now (an older service): a dash, and no line of states.
  const older = { feeds: [{ feeds: 'browser', limit: 4, inProgress: 3, ready: 12, queues: ['invoices', 'orders'] }] };
  assert.equal((await cli(['feeds', 'list'], { answer: () => ({ status: 200, body: older }) })).out, 'FEEDS  RUNS AT ONCE  IN PROGRESS  READY  QUEUES  MAY RUN NOW  MACHINES ONLINE\nbrowser  4  3  12  invoices,orders  -  -\n');
  assert.match((await cli(['feeds', 'list'], { answer: () => ({ status: 200, body: { feeds: [] } }) })).out, /^No queue feeds anything yet/);

  const answer = (q) => ({ status: 200, body: { feeds: q.body.feeds, limit: q.body.limit, from: 4, changed: q.body.limit !== 4, setAt: 'x', setBy: 'admin-key' } });
  const lower = await cli(['feeds', 'set', 'browser', '--limit', '2'], { answer });
  assert.equal(lower.code, 0);
  assert.deepEqual(lower.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/feeds', method: 'POST', authorization: `Bearer ${ADMIN_KEY}`, body: { feeds: 'browser', limit: 2 }, redirect: 'manual' }]);
  assert.equal(lower.out, 'browser takes 2 runs at once now (it was 4). The runs in progress go on: claims hand out nothing more until fewer are in progress.\n');
  assert.equal((await cli(['feeds', 'set', 'browser', '--limit', '8'], { answer })).out, 'browser takes 8 runs at once now (it was 4).\n');
  assert.equal((await cli(['feeds', 'set', 'browser', '--limit', '4'], { answer })).out, 'browser takes 4 runs at once already: nothing changed.\n');
  for (const argv of [['feeds'], ['feeds', 'set', 'browser'], ['feeds', 'set', '--limit', '2'], ['feeds', 'set', 'Browser', '--limit', '2'], ['feeds', 'set', 'browser', '--limit', '0'],
    ['feeds', 'set', 'browser', 'pool:x', '--limit', '2'], ['feeds', 'list', 'browser']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, [], argv.join(' '));
  }
  assert.equal((await cli(['feeds', 'set', 'browser'], { answer })).err, 'feeds set needs --limit <n>: the most runs at once\n');
  const unknown = await cli(['feeds', 'set', 'pool:hr', '--limit', '2'], { answer: () => ({ status: 404, body: { error: 'not_found', message: TARGET_TEXTS.notFound('pool:hr') } }) });
  assert.equal(unknown.code, 2);
  assert.equal(unknown.err, 'Nothing feeds pool:hr yet: it gets its limit when the first queue that feeds it is made.\n');
  assert.match(USAGE, /^ {2}feeds list \| feeds set <browser\|pool:name> --limit <n> {3}what the queues feed/m);
});

test('item resolve: an item in review becomes new, done or failed, on the admin API; anything else is refused before it is sent', async () => {
  const answer = (q) => ({ status: 200, body: { id: '42', reference: 'INV-1', status: q.body.to, attempts: 2, queue: 'invoices', createdAt: 'x', updatedAt: 'x' } });
  const r = await cli(['item', 'resolve', '42', '--to', 'failed'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/items/42/resolve', method: 'POST', authorization: `Bearer ${ADMIN_KEY}`, body: { to: 'failed' }, redirect: 'manual' }]);
  assert.equal(r.out, 'Item 42 (reference INV-1) of queue invoices is decided: it is failed and is not run again.\n');
  assert.equal((await cli(['item', 'resolve', '42', '--to', 'new'], { answer })).out, 'Item 42 (reference INV-1) of queue invoices is decided: it is claimed again, as its next attempt.\n');
  assert.deepEqual((await cli(['item', 'resolve', '42', '--to', 'done'], { answer })).sent[0].body, { to: 'done' });
  for (const argv of [['item', 'resolve', '42'], ['item', 'resolve', '42', '--to', 'review'], ['item', 'resolve', '42', '--to', 'NEW'], ['item', 'resolve', '4/2', '--to', 'done'], ['item', 'resolve', '--to', 'done'], ['item', 'resolve', '42', '--to']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, [], argv.join(' '));
  }
  assert.match((await cli(['item', 'resolve', '42'], { answer })).err, /--to new, done or failed/);
  const notInReview = await cli(['item', 'resolve', '42', '--to', 'done'], { answer: () => ({ status: 409, body: { error: 'invalid_state', message: 'Only an item in review can be resolved.' } }) });
  assert.equal(notInReview.code, 2);
  assert.equal(notInReview.err, 'RPA Control refused: invalid_state (Only an item in review can be resolved.)\n');
});

test('items: a queue\'s items of one status, one line each with the reason, never a payload, result or error text; the next page named; anything else refused before it is sent', async () => {
  const ago = (s) => new Date(Date.now() - s * 1000).toISOString();
  const items = [
    { id: '7', reference: 'INV-7', status: 'review', attempts: 2, deferrals: 0, failureKind: 'system', reason: 'submitted', error: 'No answer after Save.', createdAt: ago(9000), updatedAt: ago(7300) },
    { id: '9', status: 'review', attempts: 1, deferrals: 30, reason: 'deferred', createdAt: ago(200), updatedAt: ago(95) },
    { id: '12', reference: 'a\u001b[2Jb', status: 'review', attempts: 1, deferrals: 0, reason: 'lock_expired', createdAt: ago(3 * 86_400), updatedAt: ago(2 * 86_400 + 5) },
  ];
  const answer = () => ({ status: 200, body: { queue: 'web', status: 'review', items, next: '12' } });
  const r = await cli(['items', 'web', '--status', 'review'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/queues/web/items?status=review', method: 'GET', authorization: `Bearer ${ADMIN_KEY}`, body: undefined, redirect: 'manual' }]);
  assert.equal(r.out, [
    'ID  STATUS  ATTEMPT  SINCE  REFERENCE  REASON',
    '7  review  2  2h  INV-7  submitted',
    '9  review  1  1m  -  deferred',
    '12  review  1  2d  a [2Jb  lock_expired',
    'More items follow: control items web --status review --after 12',
    '',
  ].join('\n'));
  assert.doesNotMatch(r.out, /No answer after Save/, 'the error text is for --json and the admin API, not the one-line view');
  assert.equal(JSON.parse((await cli(['items', 'web', '--status', 'review', '--json'], { answer })).out).items[0].error, 'No answer after Save.');
  // A failed item shows its failure kind, an item that waits nothing; the age in seconds, minutes, hours and days.
  const line = await cli(['items', 'web', '--status', 'failed'], { answer: () => ({ status: 200, body: { queue: 'web', status: 'failed', items: [{ id: '3', status: 'failed', attempts: 0, deferrals: 0, failureKind: 'cancelled', createdAt: ago(50), updatedAt: ago(40) }] } }) });
  assert.equal(line.out, 'ID  STATUS  ATTEMPT  SINCE  REFERENCE  REASON\n3  failed  0  40s  -  cancelled\n');
  // Without --status: the items that can be handed out now; --after asks for the next page.
  const plain = await cli(['items', 'Web', '--after', '12'], { answer: () => ({ status: 200, body: { queue: 'web', status: 'new', items: [] } }) });
  assert.equal(plain.sent[0].url, 'http://127.0.0.1:8081/v1/admin/queues/Web/items?status=new&after=12');
  assert.equal(plain.out, 'Queue web has no new item after 12.\n');
  assert.equal((await cli(['items', 'web'], { answer: () => ({ status: 200, body: { queue: 'web', status: 'new', items: [] } }) })).out, 'Queue web has no new item.\n');
  for (const status of ['new', 'deferred', 'in_progress', 'done', 'failed', 'review']) {
    assert.equal((await cli(['items', 'web', '--status', status], { answer })).sent[0].url, `http://127.0.0.1:8081/v1/admin/queues/web/items?status=${status}`);
  }
  for (const argv of [['items'], ['items', 'web', 'more'], ['items', 'web', '--status', 'waiting'], ['items', 'web', '--status', 'NEW'], ['items', 'web', '--after', '012'], ['items', 'web', '--after', 'x'], ['items', 'a/b'], ['items', 'web', '--status']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, [], argv.join(' '));
  }
  assert.equal((await cli(['items', 'web', '--status', 'waiting'], { answer })).err, '--status is one of new, deferred, in_progress, done, failed, review\n');
  // A queue that does not exist: the admin API's 404, said as every refusal.
  const missing = await cli(['items', 'nope'], { answer: () => ({ status: 404, body: { error: 'not_found', message: 'There is no such queue.' } }) });
  assert.deepEqual([missing.code, missing.out, missing.err], [2, '', 'RPA Control refused: not_found (There is no such queue.)\n']);
  // A 5xx: its status only, nothing of its body.
  for (const status of [500, 502, 503]) {
    const broken = await cli(['items', 'web'], { answer: () => ({ status, body: { error: 'internal_error', message: 'detail-from-the-body' } }) });
    assert.deepEqual([broken.code, broken.err], [2, `RPA Control refused: HTTP ${status}\n`]);
  }
  assert.match(USAGE, /^ {2}items <queue> \[--status <status>\] \[--after <id>\] {9}a queue's items of one status \(new unless --status says\),$/m);
});

test('item cancel: an item that waits is cancelled on the admin API, with no body; an item a bot holds is refused as the service says; a wrong id is refused before it is sent', async () => {
  const answer = () => ({ status: 200, body: { id: '7', reference: 'INV-7', status: 'failed', failureKind: 'cancelled', attempts: 0, deferrals: 0, queue: 'invoices', createdAt: 'x', updatedAt: 'x' } });
  const r = await cli(['item', 'cancel', '7'], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent, [{ url: 'http://127.0.0.1:8081/v1/admin/items/7/cancel', method: 'POST', authorization: `Bearer ${ADMIN_KEY}`, body: undefined, redirect: 'manual' }]);
  assert.equal(r.out, 'Item 7 (reference INV-7) of queue invoices is cancelled: it is failed (cancelled) and is never handed out.\n');
  const held = await cli(['item', 'cancel', '7'], { answer: () => ({ status: 409, body: { error: 'invalid_state', message: 'Only an item that waits can be cancelled.' } }) });
  assert.deepEqual([held.code, held.err], [2, 'RPA Control refused: invalid_state (Only an item that waits can be cancelled.)\n']);
  const broken = await cli(['item', 'cancel', '7'], { answer: () => ({ status: 500, body: { error: 'internal_error', message: 'detail-from-the-body' } }) });
  assert.equal(broken.err, 'RPA Control refused: HTTP 500\n');
  for (const argv of [['item', 'cancel'], ['item', 'cancel', '4/2'], ['item', 'cancel', '7', '8']]) {
    const refused = await cli(argv, { answer });
    assert.equal(refused.code, 1, argv.join(' '));
    assert.deepEqual(refused.sent, [], argv.join(' '));
  }
  assert.match(USAGE, /^ {2}item cancel <id> {2,}end an item that waits \(new or deferred\): it fails as$/m);
});

test('machines, approve, release, revoke: the admin API paths, by name', async () => {
  const answer = (q) => (q.method === 'GET'
    ? { status: 200, body: { machines: [{ machineId: 'm', name: 'PC-01', pool: 'finance', status: 'active', version: '0.3.0', online: true, busy: false, lastSeen: null }] } }
    : { status: 200, body: { machineId: 'm', name: 'PC-01', pool: 'finance', status: 'revoked' } });
  const list = await cli(['machines'], { answer });
  assert.equal(list.out, 'NAME  POOL  STATUS  CONNECTION  LAST SEEN\nPC-01  finance  active  online  never seen\nWhether new machines wait for approval is not known: this RPA Control does not say.\n', 'a header line names the columns');
  const paths = [];
  for (const action of ['approve', 'release', 'revoke']) {
    const r = await cli([action, 'PC-01'], { answer });
    assert.equal(r.code, 0);
    assert.match(r.out, /^PC-01: revoked$/m);
    paths.push(r.sent[0].url);
  }
  assert.deepEqual(paths, ['approve', 'release', 'revoke'].map((a) => `http://127.0.0.1:8081/v1/admin/machines/PC-01/${a}`));
});

test('names follow the service\'s rule, the protocol\'s name format: what the service accepts is sent, what it refuses is not', async () => {
  const { pattern, accept, refuse } = JSON.parse(readFileSync(new URL('../protocol/fixtures/constants.json', import.meta.url), 'utf8')).formats.name;
  // Only what is sent counts here: the stand-in refuses every request.
  const answer = () => ({ status: 404, body: { error: 'not_found', message: 'No such machine.' } });
  // The samples, and the two that the earlier rule of this command line let through (64 characters, a leading dash).
  for (const name of [...accept, ...refuse, 'a'.repeat(64), '-x']) {
    const ok = new RegExp(pattern).test(name);
    assert.equal(matchesFormat('name', name), ok, `the service's check agrees with the pattern: ${JSON.stringify(name)}`);
    // A comma-separated list takes its names with the spaces around them trimmed, on both command lines.
    const listed = new RegExp(pattern).test(name.trim());
    for (const [argv, expected] of [[['approve', name], ok], [['token', '--pool', name], ok], [['key', 'create', '--pools', name], listed]]) {
      const r = await cli(argv, { answer });
      assert.equal(r.sent.length, expected ? 1 : 0, `${argv.slice(0, 2).join(' ')} ${JSON.stringify(name)}`);
      if (!expected && argv[0] !== 'key') {
        assert.equal(r.code, 1);
        // A name the parser takes as a word is refused by the rule, said as the service says it (an empty --pool is
        // a missing one).
        if (name !== '' && !name.startsWith('-')) assert.match(r.err, /is 1 to 63 of A-Z a-z 0-9 \. _ -, starting with a letter or digit/);
      }
    }
  }
});

test('a key or token on the command line, or a malformed command, is refused before anything is sent and never echoed', async () => {
  for (const argv of [['token', '--pool', ADMIN_KEY], ['key', 'create', '--pools', CLIENT_KEY], ['approve', TOKEN], ['machines', METRICS_TOKEN], ['audit', '--after', HEALTH_TOKEN], ['revoke', '../tokens'], ['token'], ['nope'], []]) {
    const r = await cli(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.deepEqual(r.sent, []);
    for (const s of [ADMIN_KEY, CLIENT_KEY, TOKEN, METRICS_TOKEN, HEALTH_TOKEN]) assert.ok(!(r.out + r.err).includes(s));
  }
  // The metrics and health tokens are refused as the other secrets are, by their prefix, with the same sentence.
  for (const s of [METRICS_TOKEN, HEALTH_TOKEN]) assert.match((await cli(['machines', s])).err, /A key or token on the command line is refused/);
});

test('the admin key off, a refusal and no answer are exit code 2 with the reason (1 is usage, as in npx n8n-nodes-rpa control)', async () => {
  const off = await cli(['machines'], { env: { ...ENV, RPA_CONTROL_ADMIN_KEY_FILE: '', RPA_CONTROL_ADMIN_KEY_EXPIRES: '' } });
  assert.equal(off.code, 2);
  assert.match(off.err, /admin key is off/);
  assert.deepEqual(off.sent, []);
  const refused = await cli(['machines'], { answer: () => ({ status: 401, body: { error: 'unauthorized', message: 'The admin API needs a valid admin key.' } }) });
  assert.equal(refused.code, 2);
  assert.match(refused.err, /unauthorized/);
  const down = await cli(['machines'], { answer: () => new TypeError('fetch failed') });
  assert.equal(down.code, 2);
  assert.match(down.err, /does not answer at http:\/\/127\.0\.0\.1:8081/);
});

test('when no replica leads (a takeover, or no database) or the leader cannot be reached, every command says so in one sentence, to try again and where to look', async () => {
  assert.equal(NOT_LEADER_TEXT, 'No replica of RPA Control leads just now (during a takeover, or while RPA Control cannot reach its database), or this one cannot reach the one that leads: try again shortly, and if it stays, the log of RPA Control says which (the replica that leads has the line "leading", and the command works there).');
  assert.equal(NOT_LEADER_TEXT.split('. ').length, 1, 'one sentence');
  const answer = () => ({ status: 503, body: { error: 'not_leader', message: 'This replica of RPA Control does not lead; try again shortly.' } });
  for (const argv of [['token', '--pool', 'finance'], ['token', 'list'], ['key', 'list'], ['machines'], ['pools'], ['revoke', 'PC-01'], ['audit']]) {
    const r = await cli(argv, { answer });
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.out, '');
    assert.equal(r.err, `${NOT_LEADER_TEXT}\n`, argv.join(' '));
  }
  // Another 503 is still said as it came.
  const busy = await cli(['machines'], { answer: () => ({ status: 503, body: { error: 'unavailable', message: 'The database does not answer.' } }) });
  assert.match(busy.err, /^RPA Control refused: unavailable/);
});

test('RPA Queue refuses every command about tokens, machines and pools, and RPA Control every command about work queues and keys for queues: the service\'s one sentence, exit 2', async () => {
  for (const [argv, error, message] of [
    [['token', '--pool', 'finance'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['token', 'list'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['token', 'revoke', '00000000-0000-0000-0000-000000000001'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['machines'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['pools'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['approve', 'PC-01'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['release', 'PC-01'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['revoke', 'PC-01'], 'machines_off', ADMIN_MESSAGES.machines_off],
    [['key', 'create', '--pools', 'finance', '--queues', 'invoices'], 'machines_off', CLIENT_KEY_ERRORS.machines_off.message],
    [['key', 'create', '--read-only', '--pools', 'finance'], 'machines_off', CLIENT_KEY_ERRORS.machines_off.message],
    [['queue', 'create', 'invoices', '--feeds', 'browser'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['feeds', 'list'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['feeds', 'set', 'browser', '--limit', '2'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['item', 'resolve', '42', '--to', 'done'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['items', 'invoices'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['item', 'cancel', '42'], 'queues_off', ADMIN_MESSAGES.queues_off],
    [['key', 'create', '--queues', 'invoices'], 'queues_off', CLIENT_KEY_ERRORS.queues_off.message],
  ]) {
    const r = await cli(argv, { answer: () => ({ status: 409, body: { error, message } }) });
    assert.equal(r.code, 2, argv.join(' '));
    assert.equal(r.out, '', argv.join(' '));
    assert.equal(r.err, `${message}\n`, argv.join(' '));
    assert.equal(r.sent.length, 1, 'sent once: the service decides, not the command line');
  }
  assert.equal(ADMIN_MESSAGES.machines_off, 'RPA Queue holds the work queues only, so it has no enrollment tokens, machines or pools: those are in RPA Control.');
  assert.equal(ADMIN_MESSAGES.queues_off, 'RPA Control connects Windows machines only, so it has no work queues: those are in RPA Queue.');
  assert.equal(CLIENT_KEY_ERRORS.queues_off.message, 'RPA Control connects Windows machines only, so a client key here names pools, or is an audit key or a read-only key: keys for work queues are in RPA Queue.');
  for (const message of [ADMIN_MESSAGES.machines_off, CLIENT_KEY_ERRORS.machines_off.message, ADMIN_MESSAGES.queues_off, CLIENT_KEY_ERRORS.queues_off.message]) {
    assert.equal(message.split('. ').length, 1, `one sentence: ${message}`);
  }
  assert.match(USAGE, /^RPA Queue refuses token, machines, pools, approve, release, revoke and keys for pools; RPA Control refuses$/m);
  assert.match(USAGE, /^queue create, feeds, items, item resolve, item cancel and keys for queues\.$/m);
});

test('the admin listener is reached on the loopback when it listens on every address, and as configured otherwise', async () => {
  assert.equal(adminOrigin({ host: undefined, port: 9091 }), 'http://127.0.0.1:9091');
  assert.equal(adminOrigin({ host: '0.0.0.0', port: 9091 }), 'http://127.0.0.1:9091');
  assert.equal(adminOrigin({ host: '::', port: 9091 }), 'http://127.0.0.1:9091');
  assert.equal(adminOrigin({ host: '::1', port: 9091 }), 'http://[::1]:9091');
  const r = await cli(['machines'], { env: { ...ENV, RPA_CONTROL_ADMIN_LISTEN: '9091' }, answer: () => ({ status: 200, body: { machines: [] } }) });
  assert.equal(r.sent[0].url, 'http://127.0.0.1:9091/v1/admin/machines');
  assert.match(r.out, /No machine has enrolled yet/);
});

test('the image entrypoint runs the command line for `control`', () => {
  const entrypoint = readFileSync(new URL('../entrypoint.sh', import.meta.url), 'utf8');
  assert.match(entrypoint, /^ {2}control\)\n(?: {4}#.*\n)* {4}shift\n {4}exec node --disable-sigusr1 "\$APP\/src\/admin-cli\.mjs" "\$@"\n {4};;$/m);
});

test('machines ends with whether a new machine waits for approval, as RPA Control has RPA_CONTROL_APPROVE_NEW_MACHINES', async () => {
  const machines = [{ machineId: 'm', name: 'PC-01', pool: 'finance', status: 'pending', version: null, online: false, busy: false, lastSeen: null }];
  const on = await cli(['machines'], { answer: () => ({ status: 200, body: { machines, approveNewMachines: true } }) });
  assert.equal(on.code, 0);
  assert.equal(on.out, 'NAME  POOL  STATUS  CONNECTION  LAST SEEN\nPC-01  finance  pending  offline  never seen\nNew machines wait as pending until an admin approves them (RPA_CONTROL_APPROVE_NEW_MACHINES is 1).\n');
  const off = await cli(['machines'], { answer: () => ({ status: 200, body: { machines: [], approveNewMachines: false } }) });
  assert.equal(off.out, 'No machine has enrolled yet.\nNew machines are active at once, with no approval (RPA_CONTROL_APPROVE_NEW_MACHINES is 0 or not set).\n');
  const json = await cli(['machines', '--json'], { answer: () => ({ status: 200, body: { machines: [], approveNewMachines: true } }) });
  assert.deepEqual(JSON.parse(json.out), { machines: [], approveNewMachines: true });
});

test('pools: the admin API\'s pool list, one line per pool under a header, the runs waiting for one machine and the longest wait in seconds', async () => {
  const pools = [
    { pool: 'finance', active: 4, online: 3, free: 0, runsWaiting: 5, runsWaitingForMachine: 2, longestWaitMs: 125_400 },
    { pool: 'hr', active: 2, online: 2, free: 2, runsWaiting: 0, runsWaitingForMachine: 0, longestWaitMs: null },
  ];
  const r = await cli(['pools'], { answer: () => ({ status: 200, body: { pools } }) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent.map((x) => [x.method, x.url]), [['GET', 'http://127.0.0.1:8081/v1/admin/pools']]);
  assert.equal(r.out, 'POOL  ACTIVE  ONLINE  FREE  WAITING  LONGEST WAIT\nfinance  4  3  0  5 (2 for one machine)  125 s\nhr  2  2  2  0  none\n');
  const json = await cli(['pools', '--json'], { answer: () => ({ status: 200, body: { pools } }) });
  assert.deepEqual(JSON.parse(json.out), { pools });
  assert.equal((await cli(['pools'], { answer: () => ({ status: 200, body: { pools: [] } }) })).out, 'No pool yet: a pool exists once a machine has enrolled in it.\n');
  const extra = await cli(['pools', 'finance']);
  assert.equal(extra.code, 1, 'pools takes no argument');
  assert.deepEqual(extra.sent, []);
  assert.match(USAGE, /^ {2}pools {2,}each pool: active machines, online and free now, runs$/m);
});

test('control help, --help and -h print the usage on stdout and exit 0; no command, or one that is not one, is usage and exit 1', async () => {
  for (const argv of [['help'], ['--help'], ['-h'], ['token', '--help'], ['key', 'create', '-h']]) {
    const r = await cli(argv);
    assert.equal(r.code, 0, argv.join(' '));
    assert.equal(r.out, `${USAGE}\n`, argv.join(' '));
    assert.equal(r.err, '');
    assert.deepEqual(r.sent, [], 'nothing is sent');
  }
  assert.match(USAGE, /^help, --help or -h prints this\.$/m);
  for (const argv of [[], ['key'], ['help', 'token'], ['--helps']]) {
    const r = await cli(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.out, '');
    assert.notEqual(r.err, '');
  }
  assert.equal((await cli([])).err, `${USAGE}\n`, 'no command: the usage, on stderr');
  // A key typed next to --help is still refused, and never echoed.
  const secret = await cli(['--help', '--pool', TOKEN]);
  assert.equal(secret.code, 1);
  assert.ok(!(secret.out + secret.err).includes(TOKEN));
});

const KEY_ID = '11111111-1111-4111-8111-111111111111';

test('key list and key revoke: the admin API paths; a key id, never a key or a hash, is shown', async () => {
  const listed = await cli(['key', 'list'], {
    answer: () => ({ status: 200, body: { clientKeys: [
      { id: KEY_ID, name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, revokedAt: null, createdBy: 'admin-key' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'old', pools: ['hr'], queues: ['q'], createdAt: '2026-11-01T00:00:00.000Z', expiresAt: null, revokedAt: '2026-12-02T00:00:00.000Z', createdBy: 'admin-key' },
    ] } }),
  });
  assert.equal(listed.code, 0);
  assert.deepEqual(listed.sent.map((q) => [q.method, q.url]), [['GET', 'http://127.0.0.1:8081/v1/admin/client-keys']]);
  assert.match(listed.out, new RegExp(`^${KEY_ID}  n8n-prod  pools finance  queues -  active$`, 'm'));
  assert.match(listed.out, /revoked 2026-12-02T00:00:00.000Z/);
  const revoked = await cli(['key', 'revoke', KEY_ID.toUpperCase()], { answer: () => ({ status: 200, body: { id: KEY_ID, name: 'n8n-prod', revokedAt: '2026-12-02T00:00:00.000Z' } }) });
  assert.equal(revoked.code, 0);
  assert.deepEqual(revoked.sent.map((q) => [q.method, q.url, q.body]), [['POST', `http://127.0.0.1:8081/v1/admin/client-keys/${KEY_ID}/revoke`, undefined]]);
  assert.match(revoked.out, /is revoked since 2026-12-02T00:00:00.000Z/);
  for (const shown of [listed.out + listed.err, revoked.out + revoked.err]) {
    for (const s of [ADMIN_KEY, CLIENT_KEY]) assert.ok(!shown.includes(s) && !shown.includes(secretHash(s)));
  }
  const missing = await cli(['key', 'revoke', KEY_ID], { answer: () => ({ status: 404, body: { error: 'not_found', message: 'There is no such client key, or no such value of it (a value revoked before is gone).' } }) });
  assert.equal(missing.code, 2);
  assert.match(missing.err, /not_found/);
});

test('key revoke refuses a key, a name or a malformed id before anything is sent', async () => {
  for (const argv of [['key', 'revoke'], ['key', 'revoke', 'n8n-prod'], ['key', 'revoke', '../tokens'], ['key', 'revoke', CLIENT_KEY], ['key', 'revoke', KEY_ID, KEY_ID], ['key', 'list', 'extra']]) {
    const r = await cli(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.deepEqual(r.sent, []);
    assert.ok(!(r.out + r.err).includes(CLIENT_KEY));
  }
});

test('key create takes --expires as a date or a time with or without milliseconds, and --queues alone', async () => {
  const answer = () => ({ status: 201, body: { id: 'k-1', name: 'n8n', pools: [], queues: ['invoices'], expiresAt: null, clientKey: `${CLIENT_KEY}@rpa.example.com` } });
  const expected = { '2027-06-30': '2027-06-30T00:00:00.000Z', '2027-06-30T00:00:00Z': '2027-06-30T00:00:00.000Z', '2027-06-30T00:00:00.000Z': '2027-06-30T00:00:00.000Z', '2027-06-30T02:00:00+02:00': '2027-06-30T00:00:00.000Z' };
  for (const [given, sent] of Object.entries(expected)) {
    const r = await cli(['key', 'create', '--queues', 'invoices', '--expires', given], { answer });
    assert.equal(r.code, 0, given);
    assert.deepEqual(r.sent[0].body, { name: 'n8n', pools: [], queues: ['invoices'], expiresAt: sent }, given);
  }
  for (const bad of ['tomorrow', '2027-02-31', '2027-06-30T00:00']) {
    const r = await cli(['key', 'create', '--pools', 'finance', '--expires', bad], { answer });
    assert.equal(r.code, 1, bad);
    assert.deepEqual(r.sent, []);
  }
  assert.equal((await cli(['key', 'create'], { answer })).code, 1, 'neither pools nor queues');
});

test('an admin key that has expired is said plainly, with the time, before anything is sent', async () => {
  const r = await cli(['machines'], { env: { ...ENV, RPA_CONTROL_ADMIN_KEY_EXPIRES: '2020-01-01T00:00:00Z' } });
  assert.equal(r.code, 2);
  assert.deepEqual(r.sent, []);
  assert.equal(r.err, 'the admin key expired on 2020-01-01T00:00:00.000Z: set RPA_CONTROL_ADMIN_KEY_EXPIRES to a future time and start RPA Control again with the new value\n');
  assert.doesNotMatch(r.err, /restart/, 'a restart of the same container keeps the old value on the compose stack');
  assert.ok(!(r.out + r.err).includes(ADMIN_KEY));
});

test('the command line reads only what it uses, so a setting the service alone needs cannot stop it (docker compose exec)', async () => {
  // docker compose exec starts the command line beside the service with the container's environment, not through the
  // compose file's start script, which is where the audit key's file is named. The service checks every setting when
  // it starts; the command line needs the admin listener and the admin key, and reads no other secret file.
  const env = {
    ...ENV,
    RPA_CONTROL_AUDIT_URL: 'https://siem.example.com/rpa-audit',
    RPA_CONTROL_AUDIT_HMAC_KEY_FILE: '',
    RPA_CONTROL_AUDIT_AUTHORIZATION_FILE: '',
    RPA_CONTROL_AUDIT_CA_FILE: '',
  };
  const answer = () => ({ status: 200, body: { endpoint: 'siem.example.com', backlog: 0, abandoned: 0, lastDeliveredAt: null, lastError: null } });
  const r = await cli(['audit'], { env, answer });
  assert.equal(r.err, '');
  assert.equal(r.code, 0);
  assert.equal(r.sent[0].url, 'http://127.0.0.1:8081/v1/admin/audit');
  assert.match(r.out, /^Audit events are delivered to siem\.example\.com\.$/m);
  assert.deepEqual([...new Set(r.read)], ['/run/secrets/admin-key'], 'the admin key is the only file the command line reads');
});

const OLD_VALUE = '55555555-5555-4555-8555-555555555555';
const NEW_VALUE = '66666666-6666-4666-8666-666666666666';

test('key rotate: makes the second value, prints it once with the command that ends the old one; --expires as for key create', async () => {
  const bound = `${CLIENT_KEY}@rpa.example.com`;
  const answer = (q) => ({ status: 201, body: {
    id: KEY_ID, name: 'n8n-prod', pools: ['finance'], queues: [], clientKey: bound,
    value: { id: NEW_VALUE, createdAt: '2026-12-03T00:00:00.000Z', expiresAt: q.body.expiresAt ?? null, expired: false },
    oldValue: { id: OLD_VALUE, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, expired: false },
  } });
  const r = await cli(['key', 'rotate', KEY_ID.toUpperCase()], { answer });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent.map((q) => [q.method, q.url, q.body]), [['POST', `http://127.0.0.1:8081/v1/admin/client-keys/${KEY_ID}/rotate`, {}]]);
  assert.equal(count(r.out, CLIENT_KEY), 1);
  assert.match(r.out, /with no expiry/);
  assert.match(r.out, new RegExp(`control key revoke ${KEY_ID} --value ${OLD_VALUE}`));
  const dated = await cli(['key', 'rotate', KEY_ID, '--expires', '2027-06-30'], { answer });
  assert.deepEqual(dated.sent[0].body, { expiresAt: '2027-06-30T00:00:00.000Z' });
  assert.match(dated.out, /valid until 2027-06-30T00:00:00.000Z/);
  const json = await cli(['key', 'rotate', KEY_ID, '--json'], { answer });
  assert.equal(JSON.parse(json.out).clientKey, bound);
  for (const argv of [['key', 'rotate'], ['key', 'rotate', 'n8n-prod'], ['key', 'rotate', KEY_ID, KEY_ID], ['key', 'rotate', KEY_ID, '--expires', 'tomorrow'], ['key', 'rotate', CLIENT_KEY]]) {
    const bad = await cli(argv, { answer });
    assert.equal(bad.code, 1, argv.join(' '));
    assert.deepEqual(bad.sent, []);
  }
  const two = await cli(['key', 'rotate', KEY_ID], { answer: () => ({ status: 409, body: { error: 'two_values', message: 'The client key has two values already.' } }) });
  assert.equal(two.code, 2);
  assert.match(two.err, /two_values/);
});

test('key revoke --value ends one value by its id; a malformed value id is refused before anything is sent', async () => {
  const r = await cli(['key', 'revoke', KEY_ID, '--value', OLD_VALUE.toUpperCase()], {
    answer: () => ({ status: 200, body: { id: KEY_ID, name: 'n8n-prod', value: { id: OLD_VALUE, revokedAt: '2026-12-03T01:00:00.000Z' } } }),
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.sent.map((q) => [q.method, q.url]), [['POST', `http://127.0.0.1:8081/v1/admin/client-keys/${KEY_ID}/values/${OLD_VALUE}/revoke`]]);
  assert.match(r.out, new RegExp(`Value ${OLD_VALUE} of client key n8n-prod \\(${KEY_ID}\\) is revoked since 2026-12-03T01:00:00.000Z`));
  for (const argv of [['key', 'revoke', KEY_ID, '--value'], ['key', 'revoke', KEY_ID, '--value', 'old'], ['key', 'revoke', KEY_ID, '--value', CLIENT_KEY]]) {
    const bad = await cli(argv);
    assert.equal(bad.code, 1, argv.join(' '));
    assert.deepEqual(bad.sent, []);
    assert.ok(!(bad.out + bad.err).includes(CLIENT_KEY));
  }
  const last = await cli(['key', 'revoke', KEY_ID, '--value', NEW_VALUE], { answer: () => ({ status: 409, body: { error: 'last_value', message: 'This is the only value of the client key.' } }) });
  assert.equal(last.code, 2);
  assert.match(last.err, /last_value/);
});

test('key list shows the old and the new value of a key that has two, with their open connections', async () => {
  const listed = await cli(['key', 'list'], {
    answer: () => ({ status: 200, body: { clientKeys: [
      { id: KEY_ID, name: 'n8n-prod', pools: ['finance'], queues: [], createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, revokedAt: null, createdBy: 'admin-key', values: [
        { id: OLD_VALUE, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, expired: false, connections: 0 },
        { id: NEW_VALUE, createdAt: '2026-12-03T00:00:00.000Z', expiresAt: '2027-06-30T00:00:00.000Z', expired: false, connections: 1 },
      ] },
    ] } }),
  });
  assert.equal(listed.code, 0);
  assert.match(listed.out, new RegExp(`^${KEY_ID}  n8n-prod  pools finance  queues -  active$`, 'm'));
  assert.match(listed.out, new RegExp(`^  old value ${OLD_VALUE}  made 2026-12-01T00:00:00.000Z  no expiry  0 open connections$`, 'm'));
  assert.match(listed.out, new RegExp(`^  new value ${NEW_VALUE}  made 2026-12-03T00:00:00.000Z  expires 2027-06-30T00:00:00.000Z  1 open connection$`, 'm'));
});

test('key list marks a key whose every value is past its expiry as expired; a key with one value still live is not', async () => {
  const EXPIRED_ID = '33333333-3333-4333-8333-333333333333';
  const value = (id, expiresAt, expired) => ({ id, createdAt: '2026-11-01T00:00:00.000Z', expiresAt, expired, connections: 0 });
  const listed = await cli(['key', 'list'], {
    answer: () => ({ status: 200, body: { clientKeys: [
      { id: EXPIRED_ID, name: 'ended', pools: [], queues: ['invoices'], createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T00:00:00.000Z', revokedAt: null, createdBy: 'admin-key', values: [value(OLD_VALUE, '2026-11-30T00:00:00.000Z', true)] },
      { id: KEY_ID, name: 'n8n-prod', pools: [], queues: ['invoices'], createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T00:00:00.000Z', revokedAt: null, createdBy: 'admin-key', values: [
        value(OLD_VALUE, '2026-11-30T00:00:00.000Z', true), value(NEW_VALUE, '2027-06-30T00:00:00.000Z', false),
      ] },
    ] } }),
  });
  assert.equal(listed.code, 0);
  assert.match(listed.out, new RegExp(`^${EXPIRED_ID}  ended  pools -  queues invoices  expired 2026-11-30T00:00:00.000Z$`, 'm'));
  assert.match(listed.out, new RegExp(`^${KEY_ID}  n8n-prod  pools -  queues invoices  expires 2026-11-30T00:00:00.000Z$`, 'm'), 'its new value still works');
  assert.match(listed.out, new RegExp(`^  old value ${OLD_VALUE}  made 2026-11-01T00:00:00.000Z  expired 2026-11-30T00:00:00.000Z  0 open connections$`, 'm'));
});

test('key rotate on a key that has expired, without --expires: the refusal is printed with the service\'s sentence', async () => {
  const r = await cli(['key', 'rotate', KEY_ID], { answer: () => ({ status: 409, body: { error: 'key_expired', message: CLIENT_KEY_ERRORS.key_expired.message } }) });
  assert.equal(r.code, 2);
  assert.match(r.err, /key_expired/);
  assert.ok(r.err.includes(CLIENT_KEY_ERRORS.key_expired.message));
});

test('with two admin keys in the file (the key being changed), the first is sent, and the second only when the first is refused', async () => {
  const NEXT = issueSecret('adminKey').secret;
  const files = { ...FILES, '/run/secrets/admin-key': `${ADMIN_KEY}\n${NEXT}\n` };
  const run = async (accepted) => {
    const sent = [];
    let out = '';
    let err = '';
    const fetchImpl = async (url, init) => {
      sent.push(init.headers.Authorization);
      const ok = accepted.includes(init.headers.Authorization);
      return new Response(JSON.stringify(ok ? { machines: [] } : { error: 'unauthorized', message: 'no' }), { status: ok ? 200 : 401, headers: { 'Content-Type': 'application/json' } });
    };
    const code = await runAdminCli(['machines'], { env: ENV, readFile: (p) => files[p], out: (s) => (out += s), err: (s) => (err += s), fetchImpl });
    return { code, sent, shown: out + err };
  };
  const first = await run([`Bearer ${ADMIN_KEY}`, `Bearer ${NEXT}`]);
  assert.deepEqual([first.code, first.sent], [0, [`Bearer ${ADMIN_KEY}`]]);
  const second = await run([`Bearer ${NEXT}`]);
  assert.deepEqual([second.code, second.sent], [0, [`Bearer ${ADMIN_KEY}`, `Bearer ${NEXT}`]]);
  const neither = await run([]);
  assert.equal(neither.code, 2);
  assert.equal(neither.sent.length, 2);
  assert.match(neither.shown, /unauthorized/);
  for (const r of [first, second, neither]) for (const s of [ADMIN_KEY, NEXT]) assert.ok(!r.shown.includes(s));
});

const TOKEN_ID = '33333333-3333-4333-8333-333333333333';

test('token list and token revoke: the admin API paths; a token id, never a token or a hash, is shown', async () => {
  const listed = await cli(['token', 'list'], {
    answer: () => ({ status: 200, body: { tokens: [
      { id: TOKEN_ID, pool: 'finance', usesLeft: 4, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z', ended: false, createdBy: 'admin-key' },
      { id: '44444444-4444-4444-8444-444444444444', pool: 'hr', usesLeft: 0, createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-02T00:00:00.000Z', ended: true, createdBy: 'admin-key' },
    ] } }),
  });
  assert.equal(listed.code, 0);
  assert.deepEqual(listed.sent.map((q) => [q.method, q.url]), [['GET', 'http://127.0.0.1:8081/v1/admin/tokens']]);
  assert.match(listed.out, new RegExp(`^${TOKEN_ID}  finance  4 uses left  expires 2026-12-02T00:00:00.000Z  active$`, 'm'));
  assert.match(listed.out, /hr  0 uses left .* ended$/m);
  assert.equal(listed.out.trim().split('\n').length, 2, 'nothing left out: no last line');
  // Ended tokens the list leaves out: a last line says how many, and what they are.
  const more = (n) => cli(['token', 'list'], { answer: () => ({ status: 200, body: { tokens: [
    { id: TOKEN_ID, pool: 'erp', usesLeft: 1, createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-02T00:00:00.000Z', ended: false, createdBy: 'admin-key' },
  ], endedNotShown: n } }) });
  const many = await more(17);
  assert.equal(many.code, 0);
  assert.equal(many.out, `${TOKEN_ID}  erp  1 use left  expires 2026-12-02T00:00:00.000Z  active\n17 older tokens are not shown: all have ended (used up, ended or expired), so none can enroll a machine.\n`);
  assert.match((await more(1)).out, /^1 older token is not shown: it has ended \(used up, ended or expired\), so it cannot enroll a machine\.$/m);
  const onlyEnded = await cli(['token', 'list'], { answer: () => ({ status: 200, body: { tokens: [], endedNotShown: 3 } }) });
  assert.doesNotMatch(onlyEnded.out, /No enrollment token has been made yet/);
  assert.equal(JSON.parse((await cli(['token', 'list', '--json'], { answer: () => ({ status: 200, body: { tokens: [], endedNotShown: 3 } }) })).out).endedNotShown, 3);
  const ended = await cli(['token', 'revoke', TOKEN_ID.toUpperCase()], { answer: () => ({ status: 200, body: { id: TOKEN_ID, pool: 'finance', ended: true } }) });
  assert.equal(ended.code, 0);
  assert.deepEqual(ended.sent.map((q) => [q.method, q.url]), [['POST', `http://127.0.0.1:8081/v1/admin/tokens/${TOKEN_ID}/revoke`]]);
  for (const bad of [['token', 'revoke'], ['token', 'revoke', 'finance'], ['token', 'revoke', TOKEN], ['token', 'list', 'x']]) {
    const r = await cli(bad);
    assert.equal(r.code, 1, bad.join(' '));
    assert.deepEqual(r.sent, []);
    assert.ok(!(r.out + r.err).includes(TOKEN));
  }
});
