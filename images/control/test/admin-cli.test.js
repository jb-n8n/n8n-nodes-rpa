// The admin command line inside the image (src/admin-cli.mjs): it reads the service's own settings, sends the admin key
// from RPA_CONTROL_ADMIN_KEY_FILE to the admin listener on the container's loopback, prints a token or client key once,
// and refuses a key or token typed on the command line before it sends anything. A stand-in fetch answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { secretHash } from '../protocol/messages.mjs';
import { issueSecret } from '../src/secrets.mjs';
import { adminOrigin, runAdminCli } from '../src/admin-cli.mjs';
import { TEST_PASSWORD } from './service-helpers.js';

const ADMIN_KEY = issueSecret('adminKey').secret;
const TOKEN = issueSecret('enrollmentToken').secret;
const CLIENT_KEY = issueSecret('clientKey').secret;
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
  let out = '';
  let err = '';
  const fetchImpl = async (url, init) => {
    const r = { url, method: init.method, authorization: init.headers.Authorization, body: init.body === undefined ? undefined : JSON.parse(init.body), redirect: init.redirect };
    sent.push(r);
    const a = answer(r);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'Content-Type': 'application/json' } });
  };
  const code = await runAdminCli(argv, { env, readFile: (p) => FILES[p], out: (s) => (out += `${s}\n`), err: (s) => (err += `${s}\n`), fetchImpl });
  return { code, out, err, sent };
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
});

test('machines, approve, release, revoke: the admin API paths, by name', async () => {
  const answer = (q) => (q.method === 'GET'
    ? { status: 200, body: { machines: [{ machineId: 'm', name: 'PC-01', pool: 'finance', status: 'active', version: '0.3.0', online: true, busy: false, lastSeen: null }] } }
    : { status: 200, body: { machineId: 'm', name: 'PC-01', pool: 'finance', status: 'revoked' } });
  const list = await cli(['machines'], { answer });
  assert.match(list.out, /^PC-01  finance  active  online  never seen$/m);
  const paths = [];
  for (const action of ['approve', 'release', 'revoke']) {
    const r = await cli([action, 'PC-01'], { answer });
    assert.equal(r.code, 0);
    assert.match(r.out, /^PC-01: revoked$/m);
    paths.push(r.sent[0].url);
  }
  assert.deepEqual(paths, ['approve', 'release', 'revoke'].map((a) => `http://127.0.0.1:8081/v1/admin/machines/PC-01/${a}`));
});

test('a key or token on the command line, or a malformed command, is refused before anything is sent and never echoed', async () => {
  for (const argv of [['token', '--pool', ADMIN_KEY], ['key', 'create', '--pools', CLIENT_KEY], ['approve', TOKEN], ['revoke', '../tokens'], ['token'], ['nope'], []]) {
    const r = await cli(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.deepEqual(r.sent, []);
    for (const s of [ADMIN_KEY, CLIENT_KEY, TOKEN]) assert.ok(!(r.out + r.err).includes(s));
  }
});

test('the admin key off, a refusal and no answer are exit code 1 with the reason', async () => {
  const off = await cli(['machines'], { env: { ...ENV, RPA_CONTROL_ADMIN_KEY_FILE: '', RPA_CONTROL_ADMIN_KEY_EXPIRES: '' } });
  assert.equal(off.code, 1);
  assert.match(off.err, /admin key is off/);
  assert.deepEqual(off.sent, []);
  const refused = await cli(['machines'], { answer: () => ({ status: 401, body: { error: 'unauthorized', message: 'The admin API needs a valid admin key.' } }) });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /unauthorized/);
  const down = await cli(['machines'], { answer: () => new TypeError('fetch failed') });
  assert.equal(down.code, 1);
  assert.match(down.err, /does not answer at http:\/\/127\.0\.0\.1:8081/);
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
  const missing = await cli(['key', 'revoke', KEY_ID], { answer: () => ({ status: 404, body: { error: 'not_found', message: 'There is no such item.' } }) });
  assert.equal(missing.code, 1);
  assert.match(missing.err, /not_found/);
});

test('key revoke refuses a key, a name or a malformed id before anything is sent', async () => {
  for (const argv of [['key', 'revoke'], ['key', 'revoke', 'n8n-prod'], ['key', 'revoke', '../tokens'], ['key', 'revoke', CLIENT_KEY], ['key', 'revoke', KEY_ID, KEY_ID], ['key', 'list', 'extra']]) {
    const r = await cli(argv);
    assert.equal(r.code, 2, argv.join(' '));
    assert.deepEqual(r.sent, []);
    assert.ok(!(r.out + r.err).includes(CLIENT_KEY));
  }
});
