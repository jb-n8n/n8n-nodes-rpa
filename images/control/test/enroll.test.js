// Enrollment (POST /v1/enroll on the service listener), enrollment tokens and the client key lookup. The tests that
// need Postgres are skipped, with a message, when RPA_CONTROL_TEST_DATABASE_URL is not set, and run in CI's control-db
// job (Postgres 16 and 17, direct and through PgBouncer), where RPA_CONTROL_REQUIRE_DB=1 makes a missing database a
// failure. The others use a stand-in pool that fails when it is asked anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:net';
import { FakeMachine } from '../protocol/fake-machine.mjs';
import { CONTROL_LIMITS, ENROLL_LIMITS } from '../protocol/limits.mjs';
import { matchesFormat, parseEnrollRequest, publicKeyText, secretHash, signedText, signText } from '../protocol/messages.mjs';
import { migrate } from '../src/db.mjs';
import { audiences, ENROLL_MESSAGES, ENROLL_REFUSALS, enrollRoute, newMachineUuid } from '../src/enroll.mjs';
import { createListener, proxyList } from '../src/http.mjs';
import { createToken, endToken, tokenRequest } from '../src/tokens.mjs';
import { issueSecret, lookupClientKey } from '../src/secrets.mjs';
import { createControl } from '../src/server.mjs';
import { dbSkip, withDatabase } from './helpers.js';
import { LOOPBACK, memoryLog, raw, testConfig } from './service-helpers.js';

const AUDIENCE = 'rpa.example.com:443';

function machineKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { privateKey, publicKey: publicKeyText(publicKey) };
}

/** An enrollment body signed with `key` (and, for a move to a new key, with `currentKey`). */
function enrollBody({ token, name, key, audience = AUDIENCE, currentKey }) {
  const fields = { audience, name, publicKey: key.publicKey, tokenHash: secretHash(token) };
  const body = { token, name, publicKey: key.publicKey, proof: signText(key.privateKey, signedText('enroll', fields)) };
  if (currentKey) body.currentKeyProof = signText(currentKey.privateKey, signedText('enroll-current-key', fields));
  return body;
}

/**
 * RPA Control listening on a service address that is also its public host name, so the audience a machine signs for is
 * the one configured. The port has to be known before the listener exists: it is found free, given up and listened on,
 * and another test process can take it in between (EADDRINUSE), so the next free one is tried.
 */
async function controlOnItsOwnAddress(pool) {
  for (let attempt = 1; ; attempt++) {
    const port = await new Promise((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    const control = createControl({ config: testConfig({ RPA_CONTROL_PUBLIC_HOSTS: `127.0.0.1:${port}` }), pool, log: memoryLog().log });
    try {
      await control.listen({ service: { host: '127.0.0.1', port }, admin: LOOPBACK.admin });
      return control;
    } catch (err) {
      await control.close(0);
      if (err?.code !== 'EADDRINUSE' || attempt === 5) throw err;
    }
  }
}

async function post(base, body, headers = {}) {
  const res = await fetch(`${base}/v1/enroll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

/** A stand-in pool that fails the test if anything asks it. */
const noDatabase = () => ({
  query: () => assert.fail('the database was asked'),
  connect: () => assert.fail('the database was asked'),
  end: async () => {},
});

/** Runs fn against a control whose service listener enrolls into a fresh, migrated database. */
async function withControl(fn, env = {}) {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const mem = memoryLog();
    const control = createControl({ config: testConfig(env), pool, log: mem.log });
    await control.listen(LOOPBACK);
    try {
      await fn({ pool, base: control.address('service'), mem });
    } finally {
      await control.close(0);
    }
  });
}

const newToken = async (pool, { poolName = 'finance', uses = 1, hours } = {}) =>
  (await createToken(pool, { pool: poolName, uses, hours, createdBy: 'test' })).token;

const usesLeft = async (pool, token) =>
  (await pool.query('SELECT uses_left FROM tokens WHERE hash = $1', [secretHash(token)])).rows[0].uses_left;

const machineRow = async (pool, name) =>
  (await pool.query("SELECT id, name, pool, public_key, status FROM machines WHERE translate(name, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') = lower($1)", [name])).rows[0];

// ---- without a database

test('the audiences of the public host names: the port always written, 443 when none is given', () => {
  assert.deepEqual(audiences(['rpa.example.com', 'rpa.example.com:8443']), ['rpa.example.com:443', 'rpa.example.com:8443']);
});

test('a machine id is 128 random bits written as a uuid: the stored key the machine leg looks up', () => {
  const ids = new Set();
  for (let i = 0; i < 32; i++) {
    const id = newMachineUuid();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.ok(matchesFormat('machineId', id));
    ids.add(id);
  }
  assert.equal(ids.size, 32);
});

test('a token takes 1 to 500 uses (default 1) and 1 to 168 hours (default 24), for a pool name', () => {
  assert.deepEqual(tokenRequest({ pool: 'finance' }), { pool: 'finance', uses: 1, hours: 24 });
  assert.deepEqual(tokenRequest({ pool: 'finance', uses: CONTROL_LIMITS.enrollmentTokenMaxUses, hours: CONTROL_LIMITS.enrollmentTokenMaxHours }), {
    pool: 'finance',
    uses: 500,
    hours: 168,
  });
  for (const uses of [0, 501, -1, 1.5, '3', null]) assert.throws(() => tokenRequest({ pool: 'finance', uses }), { field: 'uses' }, String(uses));
  for (const hours of [0, 169, 2.5, '24', null]) assert.throws(() => tokenRequest({ pool: 'finance', hours }), { field: 'hours' }, String(hours));
  for (const pool of [undefined, '', '-x', 'a b', 'x'.repeat(64)]) assert.throws(() => tokenRequest({ pool }), { field: 'pool' }, String(pool));
});

test('a malformed client key is refused without a database query', async () => {
  for (const key of [undefined, '', 'rpa_ck_short', `rpa_et_${'A'.repeat(43)}`, `rpa_ck_${'A'.repeat(43)}@rpa.example.com`]) {
    assert.equal(await lookupClientKey(noDatabase(), key), undefined);
  }
});

test('enrollment refuses a body that is not an enrollment request before it asks the database, with no-store', async () => {
  const { log, text } = memoryLog();
  const control = createControl({ config: testConfig(), pool: noDatabase(), log });
  await control.listen(LOOPBACK);
  try {
    const base = control.address('service');
    const token = issueSecret('enrollmentToken').secret;
    const key = machineKey();
    const cases = [
      ['not json', 'invalid_message'],
      ['[]', 'invalid_message'],
      [JSON.stringify({ ...enrollBody({ token, name: 'pc-01', key }), token: issueSecret('clientKey').secret }), 'invalid_message'],
      [JSON.stringify({ ...enrollBody({ token, name: 'pc-01', key }), name: 'bad name' }), 'invalid_message'],
    ];
    for (const [body, code] of cases) {
      const r = await post(base, body);
      assert.equal(r.status, 400);
      assert.equal(r.json.error, code);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    // A declared body over the limit is refused before it is read.
    const big = await raw(base, `POST /v1/enroll HTTP/1.1\r\nHost: rpa.example.com\r\nContent-Type: application/json\r\nContent-Length: ${ENROLL_LIMITS.maxBodyBytes + 1}\r\n\r\n{`);
    assert.match(big.data, /^HTTP\/1\.1 413 /);
    assert.match(big.data, /\r\nCache-Control: no-store\r\n/i);
    assert.match(big.data, /"error":"too_large"/);
    assert.equal(big.closedBy, 'server');
    // The route is on the service listener only.
    const admin = await fetch(`${control.address('admin')}/v1/enroll`, { method: 'POST', body: '{}' });
    assert.equal(admin.status, 404);
    assert.ok(!text().includes(token), 'the token is in no log line');
  } finally {
    await control.close(0);
  }
});

/** The enrollment route alone on a service listener (proxies: TRUSTED_PROXIES), with a clock the test moves. */
async function withEnrollRoute(fn, { proxies = [], pool = noDatabase() } = {}) {
  const clock = { t: 1_000_000 };
  const mem = memoryLog();
  const service = createListener('service', { log: mem.log, proxies: proxyList(proxies) });
  service.route('POST', '/v1/enroll', enrollRoute({ pool, config: { publicHosts: ['rpa.example.com'] }, log: mem.log, now: () => clock.t }));
  await new Promise((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  try {
    await fn({ base: `http://127.0.0.1:${service.server.address().port}`, clock });
  } finally {
    await service.drain(0);
    await service.closeRemaining(0);
  }
}

test('refused enrollments are limited per address: past the limit 429 rate_limited with Retry-After, before the body is read, and another address is not held back', async () => {
  await withEnrollRoute(async ({ base, clock }) => {
    const from = (address) => ({ 'X-Forwarded-For': address });
    for (let i = 0; i < ENROLL_REFUSALS.limit; i++) assert.equal((await post(base, 'not json', from('192.0.2.7'))).status, 400, `refusal ${i + 1}`);
    const over = await post(base, 'not json', from('192.0.2.7'));
    assert.equal(over.status, 429);
    assert.deepEqual(over.json, { error: 'rate_limited', message: ENROLL_MESSAGES.rate_limited });
    assert.equal(over.headers.get('retry-after'), String(ENROLL_REFUSALS.windowMs / 1000));
    assert.equal(over.headers.get('cache-control'), 'no-store');
    // The body of a limited address is not read: a declared body far over the read limit gets the same 429, at once.
    const big = await raw(base, `POST /v1/enroll HTTP/1.1\r\nHost: rpa.example.com\r\nX-Forwarded-For: 192.0.2.7\r\nContent-Type: application/json\r\nContent-Length: ${ENROLL_LIMITS.maxBodyBytes * 4}\r\n\r\n{`);
    assert.match(big.data, /^HTTP\/1\.1 429 /);
    assert.equal(big.closedBy, 'server');
    // Another address is answered as before: its request is read and judged.
    assert.equal((await post(base, 'not json', from('198.51.100.9'))).status, 400, 'another address');
    assert.equal((await post(base, 'not json', from('192.0.2.8'))).status, 400, 'the next IPv4 address');
    clock.t += ENROLL_REFUSALS.windowMs;
    assert.equal((await post(base, 'not json', from('192.0.2.7'))).status, 400, 'after the window');
  }, { proxies: ['127.0.0.1'] });
});

test('the enrollment limit counts the address the listener decided: X-Forwarded-For from a peer that is not a trusted proxy chooses nothing', async () => {
  await withEnrollRoute(async ({ base }) => {
    for (let i = 0; i < ENROLL_REFUSALS.limit; i++) assert.equal((await post(base, 'not json', { 'X-Forwarded-For': `192.0.2.${i + 1}` })).status, 400);
    const r = await post(base, 'not json', { 'X-Forwarded-For': '203.0.113.50' });
    assert.equal(r.status, 429, 'counted under the peer address, whatever the header says');
  });
});

test('enrollment reads a body of up to 16 KiB; one byte more is refused 413, declared or streamed, before more is read', async () => {
  const control = createControl({ config: testConfig(), pool: noDatabase(), log: memoryLog().log });
  await control.listen(LOOPBACK);
  try {
    const base = control.address('service');
    const limit = ENROLL_LIMITS.maxBodyBytes;
    assert.equal(limit, 16_384);
    const head = 'POST /v1/enroll HTTP/1.1\r\nHost: rpa.example.com\r\nContent-Type: application/json\r\n';
    // At the limit: read and parsed. Its name is one the format refuses, so the answer shows it was parsed, and the
    // database is never asked.
    const body = JSON.stringify({ ...enrollBody({ token: issueSecret('enrollmentToken').secret, name: 'pc-01', key: machineKey() }), name: 'bad name' });
    const atLimit = body + ' '.repeat(limit - Buffer.byteLength(body));
    assert.equal(Buffer.byteLength(atLimit), limit);
    const read = await post(base, atLimit);
    assert.equal(read.status, 400);
    assert.equal(read.json.error, 'invalid_message');
    assert.equal(read.json.message, 'The enrollment request is not valid: the field name is missing or not valid.');
    // One byte over, declared: refused on the Content-Length, with one byte of the body sent and none read.
    const declared = await raw(base, `${head}Content-Length: ${limit + 1}\r\n\r\n{`);
    assert.match(declared.data, /^HTTP\/1\.1 413 /);
    assert.match(declared.data, /"error":"too_large"/);
    assert.equal(declared.closedBy, 'server');
    // One byte over, streamed with no declared length: the limit's worth, then one more byte, and no end of the body.
    // The byte past the limit is refused at once, without waiting for the rest.
    const chunk = (text) => `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
    const streamed = await raw(base, [[0, `${head}Transfer-Encoding: chunked\r\n\r\n${chunk(' '.repeat(limit))}`], [100, chunk('{')]]);
    assert.match(streamed.data, /^HTTP\/1\.1 413 /);
    assert.match(streamed.data, /"error":"too_large"/);
    assert.equal(streamed.closedBy, 'server');
    assert.ok(streamed.ms < 3000, `refused after ${streamed.ms} ms, not at the end of a body that never ends`);
  } finally {
    await control.close(0);
  }
});

test('the largest enrollment request a client can build is 476 bytes: the 16 KiB read is more than 30 times that', () => {
  // The longest name the format allows (63 characters), a token, a public key, the proof and the optional
  // currentKeyProof (the RPA Supervisor never sends one: its requests are 369 bytes at most), in compact JSON with the
  // fields in the Supervisor's order (ControlMessages.EnrollBody writes it so, and escapes none of these characters).
  const name = `A${'b'.repeat(62)}`;
  assert.ok(matchesFormat('name', name) && !matchesFormat('name', `${name}b`), 'the longest name');
  const largest = JSON.stringify(enrollBody({ token: issueSecret('enrollmentToken').secret, name, key: machineKey(), currentKey: machineKey() }));
  assert.equal(parseEnrollRequest(largest).name, name, 'a request RPA Control accepts');
  const bytes = Buffer.byteLength(largest);
  assert.equal(bytes, 476);
  const { currentKeyProof, ...supervisors } = JSON.parse(largest);
  assert.ok(currentKeyProof);
  assert.equal(Buffer.byteLength(JSON.stringify(supervisors)), 369);
  // The margin: room for whitespace and for fields a later version adds.
  assert.ok(ENROLL_LIMITS.maxBodyBytes > 30 * bytes, `${ENROLL_LIMITS.maxBodyBytes} bytes is ${(ENROLL_LIMITS.maxBodyBytes / bytes).toFixed(1)} times ${bytes}`);
});

// ---- with a database

test('a token is stored as its hash with its pool, uses and expiry; defaults 1 use and 24 hours', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const made = await createToken(pool, { pool: 'Finance', createdBy: 'admin' });
    assert.match(made.token, /^rpa_et_[A-Za-z0-9_-]{43}$/);
    assert.equal(JSON.stringify(made).includes(made.token), false, 'the token is not in the JSON of the result');
    const { rows } = await pool.query('SELECT hash, pool, uses_left, EXTRACT(EPOCH FROM expires_at - created_at)::int AS life FROM tokens');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hash, secretHash(made.token));
    assert.equal(rows[0].pool, 'Finance');
    assert.equal(rows[0].uses_left, 1);
    assert.equal(rows[0].life, 24 * 3600);
    const most = await createToken(pool, { pool: 'finance', uses: 500, hours: 168, createdBy: 'admin' });
    const r = await pool.query('SELECT uses_left, EXTRACT(EPOCH FROM expires_at - created_at)::int AS life FROM tokens WHERE id = $1', [most.id]);
    assert.equal(r.rows[0].uses_left, 500);
    assert.equal(r.rows[0].life, 168 * 3600);
  });
});

test('enrollment uses one token use and adds an active machine in the token pool; the answer names its id and status', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base, mem }) => {
    const token = await newToken(pool, { poolName: 'Finance', uses: 2 });
    const key = machineKey();
    const r = await post(base, enrollBody({ token, name: 'PC-01', key }));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(r.json).sort(), ['machineId', 'name', 'pool', 'status']);
    assert.equal(r.json.name, 'PC-01');
    assert.equal(r.json.pool, 'Finance');
    assert.equal(r.json.status, 'active');
    assert.ok(matchesFormat('machineId', r.json.machineId));
    const row = await machineRow(pool, 'pc-01');
    assert.equal(row.id, r.json.machineId, 'the stored id is the id the machine signs with');
    assert.equal(row.public_key, key.publicKey);
    assert.equal(await usesLeft(pool, token), 1);
    assert.ok(!mem.text().includes(token), 'the token is in no log line');
    assert.ok(!mem.text().includes(secretHash(token)), 'nor its hash');
  });
});

test('an unknown, expired or used-up token is one answer, token_invalid, and changes nothing', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const key = machineKey();
    const unknown = issueSecret('enrollmentToken').secret;
    const expired = issueSecret('enrollmentToken');
    await pool.query(
      "INSERT INTO tokens (hash, pool, uses_left, created_at, expires_at, created_by) VALUES ($1, 'finance', 5, now() - interval '2 hours', now() - interval '1 second', 'test')",
      [expired.hash],
    );
    const usedUp = await newToken(pool);
    assert.equal((await post(base, enrollBody({ token: usedUp, name: 'pc-00', key: machineKey() }))).status, 200);
    for (const token of [unknown, expired.secret, usedUp]) {
      const r = await post(base, enrollBody({ token, name: 'pc-01', key }));
      assert.equal(r.status, 403);
      assert.equal(r.json.error, 'token_invalid');
    }
    assert.equal(await machineRow(pool, 'pc-01'), undefined);
    assert.equal(await usesLeft(pool, expired.secret), 5);
  });
});

test('a good token enrolls from an address whose neighbour (another address) is past the refusal limit', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    await withEnrollRoute(async ({ base }) => {
      for (let i = 0; i <= ENROLL_REFUSALS.limit; i++) await post(base, 'not json', { 'X-Forwarded-For': '192.0.2.7' });
      assert.equal((await post(base, 'not json', { 'X-Forwarded-For': '192.0.2.7' })).status, 429);
      const token = await newToken(pool);
      const r = await post(base, enrollBody({ token, name: 'pc-limit', key: machineKey() }), { 'X-Forwarded-For': '198.51.100.9' });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.status, 'active');
    }, { proxies: ['127.0.0.1'], pool });
  });
});

test('five enrollments racing for a token of three uses: exactly three win', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 3 });
    const answers = await Promise.all(['pc-a', 'pc-b', 'pc-c', 'pc-d', 'pc-e'].map((name) => post(base, enrollBody({ token, name, key: machineKey() }))));
    assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 200, 403, 403]);
    assert.deepEqual([...new Set(answers.filter((r) => r.status === 403).map((r) => r.json.error))], ['token_invalid']);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM machines')).rows[0].n, 3);
    assert.equal(await usesLeft(pool, token), 0);
  });
});

test('a token an admin ended is refused like an unknown one and enrolls nothing', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const made = await createToken(pool, { pool: 'finance', uses: 5, createdBy: 'test' });
    assert.deepEqual(await endToken(pool, made.id), { id: made.id, pool: 'finance', changed: true });
    assert.deepEqual(await endToken(pool, made.id), { id: made.id, pool: 'finance', changed: false });
    const r = await post(base, enrollBody({ token: made.token, name: 'pc-01', key: machineKey() }));
    assert.deepEqual([r.status, r.json.error], [403, 'token_invalid']);
    assert.equal(await machineRow(pool, 'pc-01'), undefined);
    assert.equal(await endToken(pool, '22222222-2222-4222-8222-222222222222'), undefined);
  });
});

test('a proof that does not verify, or names another audience, is proof_invalid and uses nothing', { skip: dbSkip }, async () => {
  await withControl(
    async ({ pool, base }) => {
      const token = await newToken(pool);
      const key = machineKey();
      const other = machineKey();
      const forged = { ...enrollBody({ token, name: 'pc-01', key }), proof: enrollBody({ token, name: 'pc-01', key: other }).proof };
      for (const body of [forged, enrollBody({ token, name: 'pc-01', key, audience: 'evil.example.com:443' }), enrollBody({ token, name: 'pc-01', key, audience: 'rpa.example.com:444' })]) {
        const r = await post(base, body);
        assert.equal(r.status, 400);
        assert.equal(r.json.error, 'proof_invalid');
      }
      assert.equal(await usesLeft(pool, token), 1);
      // Each configured public host name is an audience (8443 written, 443 implied).
      assert.equal((await post(base, enrollBody({ token, name: 'pc-01', key, audience: 'rpa.example.com:8443' }))).status, 200);
    },
    { RPA_CONTROL_PUBLIC_HOSTS: 'rpa.example.com,rpa.example.com:8443' },
  );
});

test('an enrolled name is name_taken, also in another ASCII case, unless the request carries its current key', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const key = machineKey();
    const first = await post(base, enrollBody({ token, name: 'pc-01', key }));
    assert.equal(first.status, 200);
    for (const name of ['pc-01', 'PC-01', 'Pc-01']) {
      const r = await post(base, enrollBody({ token, name, key: machineKey() }));
      assert.equal(r.status, 409, name);
      assert.equal(r.json.error, 'name_taken');
    }
    // A currentKeyProof made with another key than the name's is not the current key.
    const intruder = machineKey();
    const bad = await post(base, enrollBody({ token, name: 'pc-01', key: machineKey(), currentKey: intruder }));
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'proof_invalid');
    assert.equal((await machineRow(pool, 'pc-01')).public_key, key.publicKey);
    assert.equal(await usesLeft(pool, token), 9, 'refusals use nothing');
  });
});

test('a repeat of an enrolled name and key returns the same id and status and uses one token use', { skip: dbSkip }, async () => {
  await withControl(
    async ({ pool, base }) => {
      const token = await newToken(pool, { uses: 3 });
      const key = machineKey();
      const first = await post(base, enrollBody({ token, name: 'pc-01', key }));
      const again = await post(base, enrollBody({ token, name: 'PC-01', key }));
      assert.equal(again.status, 200);
      assert.deepEqual(again.json, first.json);
      assert.equal(first.json.status, 'pending');
      assert.equal(await usesLeft(pool, token), 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM machines')).rows[0].n, 1);
    },
    { RPA_CONTROL_APPROVE_NEW_MACHINES: '1' },
  );
});

test('a move to a new key keeps the id and never makes the status active', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const oldKey = machineKey();
    const first = await post(base, enrollBody({ token, name: 'pc-01', key: oldKey }));
    assert.equal(first.json.status, 'active');
    const newKey = machineKey();
    const moved = await post(base, enrollBody({ token, name: 'pc-01', key: newKey, currentKey: oldKey }));
    assert.equal(moved.status, 200);
    assert.equal(moved.json.machineId, first.json.machineId);
    assert.equal(moved.json.status, 'active', 'approval off: an active machine stays active');
    assert.equal((await machineRow(pool, 'pc-01')).public_key, newKey.publicKey);
    // A pending machine that moves stays pending.
    await pool.query("UPDATE machines SET status = 'pending'");
    const third = machineKey();
    const again = await post(base, enrollBody({ token, name: 'pc-01', key: third, currentKey: newKey }));
    assert.equal(again.json.status, 'pending');
    assert.equal(again.json.machineId, first.json.machineId);
  });
});

test('with approval of new machines on, a new machine and a move to a new key answer pending', { skip: dbSkip }, async () => {
  await withControl(
    async ({ pool, base }) => {
      const token = await newToken(pool, { uses: 10 });
      const key = machineKey();
      const first = await post(base, enrollBody({ token, name: 'pc-01', key }));
      assert.equal(first.json.status, 'pending');
      assert.equal((await machineRow(pool, 'pc-01')).status, 'pending');
      await pool.query("UPDATE machines SET status = 'active'");
      const moved = await post(base, enrollBody({ token, name: 'pc-01', key: machineKey(), currentKey: key }));
      assert.equal(moved.json.status, 'pending');
      assert.equal(moved.json.machineId, first.json.machineId);
      assert.equal((await machineRow(pool, 'pc-01')).status, 'pending');
    },
    { RPA_CONTROL_APPROVE_NEW_MACHINES: '1' },
  );
});

test('a revoked machine name is name_taken until released; a released name goes to the first valid token of its pool', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const finance = await newToken(pool, { poolName: 'finance', uses: 10 });
    const hr = await newToken(pool, { poolName: 'hr', uses: 10 });
    const first = await post(base, enrollBody({ token: finance, name: 'pc-01', key: machineKey() }));
    await pool.query("UPDATE machines SET status = 'revoked'");
    const whileRevoked = await post(base, enrollBody({ token: finance, name: 'pc-01', key: machineKey() }));
    assert.equal(whileRevoked.status, 409);
    assert.equal(whileRevoked.json.error, 'name_taken');
    await pool.query("UPDATE machines SET status = 'released'");
    const otherPool = await post(base, enrollBody({ token: hr, name: 'pc-01', key: machineKey() }));
    assert.equal(otherPool.status, 409, 'a token of another pool does not take a released name');
    assert.equal(otherPool.json.error, 'name_taken');
    const fresh = machineKey();
    const taken = await post(base, enrollBody({ token: finance, name: 'PC-01', key: fresh }));
    assert.equal(taken.status, 200);
    assert.notEqual(taken.json.machineId, first.json.machineId, 'a new machine gets a new id');
    assert.equal(taken.json.name, 'PC-01');
    assert.equal(taken.json.status, 'active');
    const row = await machineRow(pool, 'pc-01');
    assert.equal(row.public_key, fresh.publicKey);
    assert.equal(row.status, 'active');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM machines')).rows[0].n, 1);
  });
});

test('a revoked key is never accepted again: not for another name, not after its name was released', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const key = machineKey();
    await post(base, enrollBody({ token, name: 'pc-01', key }));
    // Revoking marks the row and lists the key (the admin API does both).
    await pool.query("UPDATE machines SET status = 'revoked'");
    await pool.query('INSERT INTO revoked_keys (public_key) VALUES ($1)', [key.publicKey]);
    const elsewhere = await post(base, enrollBody({ token, name: 'pc-02', key }));
    assert.equal(elsewhere.status, 410);
    assert.equal(elsewhere.json.error, 'machine_revoked');
    await pool.query("UPDATE machines SET status = 'released'");
    for (const name of ['pc-01', 'pc-03']) {
      const r = await post(base, enrollBody({ token, name, key }));
      assert.equal(r.status, 410, name);
      assert.equal(r.json.error, 'machine_revoked');
    }
    // Nor as the new key of an enrolled name.
    const holder = machineKey();
    await post(base, enrollBody({ token, name: 'pc-04', key: holder }));
    const move = await post(base, enrollBody({ token, name: 'pc-04', key, currentKey: holder }));
    assert.equal(move.status, 410);
    assert.equal((await machineRow(pool, 'pc-04')).public_key, holder.publicKey);
  });
});

test('a repeat with a revoked key is refused: one key under two names (as an earlier build allowed), one of them revoked', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const key = machineKey();
    assert.equal((await post(base, enrollBody({ token, name: 'pc-b', key }))).status, 200);
    // pc-a holds the same key, revoked: enrollment no longer makes such a pair, an earlier build's database may hold one.
    await pool.query("INSERT INTO machines (name, pool, public_key, status) VALUES ('pc-a', 'finance', $1, 'revoked')", [key.publicKey]);
    const before = await machineRow(pool, 'pc-b');
    const left = await usesLeft(pool, token);
    const r = await post(base, enrollBody({ token, name: 'pc-b', key }));
    assert.equal(r.status, 410);
    assert.equal(r.json.error, 'machine_revoked');
    assert.deepEqual(await machineRow(pool, 'pc-b'), before, "nothing changed in pc-b's row");
    assert.equal(await usesLeft(pool, token), left, 'a refusal uses nothing');
  });
});

test('one key is enrolled under one name: another name with that key, or a move to it, is name_taken and changes nothing', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const key = machineKey();
    assert.equal((await post(base, enrollBody({ token, name: 'pc-a', key }))).status, 200);
    const left = await usesLeft(pool, token);
    for (const status of ['active', 'pending']) {
      await pool.query("UPDATE machines SET status = $1 WHERE name = 'pc-a'", [status]);
      const second = await post(base, enrollBody({ token, name: 'pc-b', key }));
      assert.equal(second.status, 409, `a second name while the first is ${status}`);
      assert.equal(second.json.error, 'name_taken');
      assert.match(second.json.message, /key is enrolled under another name/);
    }
    assert.equal(await machineRow(pool, 'pc-b'), undefined, 'no second row');
    // Nor as the new key an enrolled name moves to.
    const own = machineKey();
    assert.equal((await post(base, enrollBody({ token, name: 'pc-c', key: own }))).status, 200);
    const left2 = await usesLeft(pool, token);
    const move = await post(base, enrollBody({ token, name: 'pc-c', key, currentKey: own }));
    assert.equal(move.status, 409);
    assert.equal(move.json.error, 'name_taken');
    assert.equal((await machineRow(pool, 'pc-c')).public_key, own.publicKey, "pc-c keeps its key");
    assert.equal(await usesLeft(pool, token), left2, 'a refusal uses nothing');
    assert.equal(left2, left - 1, 'only pc-c used a use');
    // A released name no longer holds its key: the machine may enroll it under another name.
    await pool.query("UPDATE machines SET status = 'released' WHERE name = 'pc-a'");
    assert.equal((await post(base, enrollBody({ token, name: 'pc-b', key }))).status, 200);
  });
});

test('a machine whose key was revoked under another name is refused on the machine leg with machine_revoked', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const control = await controlOnItsOwnAddress(pool);
    const base = control.address('service');
    const rows = 'INSERT INTO machines (id, name, pool, public_key, status) VALUES ($1, $2, $3, $4, $5)';
    try {
      // What an earlier build let through: one key under two names, then one of them revoked (as the admin API does it:
      // the row marked, the key listed). And a key whose only trace is a revoked row (revoked before revoked_keys).
      const listed = new FakeMachine({ machineId: newMachineUuid() });
      await pool.query(rows, [newMachineUuid(), 'PC-A', 'finance', listed.publicKey, 'revoked']);
      await pool.query('INSERT INTO revoked_keys (public_key) VALUES ($1)', [listed.publicKey]);
      await pool.query(rows, [listed.machineId, 'PC-B', 'finance', listed.publicKey, 'active']);
      const unlisted = new FakeMachine({ machineId: newMachineUuid() });
      await pool.query(rows, [newMachineUuid(), 'PC-C', 'finance', unlisted.publicKey, 'revoked']);
      await pool.query(rows, [unlisted.machineId, 'PC-D', 'finance', unlisted.publicKey, 'active']);
      for (const machine of [listed, unlisted]) {
        try {
          await assert.rejects(machine.connect(base), (e) => e.reason === 'machine_revoked' && e.authSent === true, machine.machineId);
        } finally {
          machine.close();
        }
      }
      // A machine with a key of its own is welcomed as before.
      const clean = new FakeMachine({ machineId: newMachineUuid() });
      await pool.query(rows, [clean.machineId, 'PC-E', 'finance', clean.publicKey, 'active']);
      try {
        assert.equal((await clean.connect(base)).name, 'PC-E');
      } finally {
        clean.close();
      }
    } finally {
      await control.close(0);
    }
  });
});

test('every enrollment, a repeat and a move included, is an audit event with the alert flag, and never holds the token', { skip: dbSkip }, async () => {
  await withControl(async ({ pool, base }) => {
    const token = await newToken(pool, { uses: 10 });
    const key = machineKey();
    const first = await post(base, enrollBody({ token, name: 'pc-01', key }));
    await post(base, enrollBody({ token, name: 'pc-01', key }));
    await post(base, enrollBody({ token, name: 'pc-01', key: machineKey(), currentKey: key }));
    await post(base, enrollBody({ token, name: 'pc-01', key: machineKey() })); // refused: no event
    const { rows } = await pool.query("SELECT source, event FROM audit_outbox ORDER BY seq");
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((r) => r.event.outcome), ['new', 'repeat', 'new_key']);
    for (const { source, event } of rows) {
      assert.equal(source, 'rpa-control');
      assert.equal(event.event, 'machine.enroll');
      assert.equal(event.alert, true);
      assert.equal(event.machine.id, first.json.machineId);
      assert.equal(event.machine.name, 'pc-01');
      assert.ok(!JSON.stringify(event).includes(token), 'no token in the event');
      assert.ok(!JSON.stringify(event).includes(secretHash(token)), 'nor its hash');
    }
  });
});

test('a machine enrolled here signs in on the machine leg with the id it was given, and is welcomed by it', { skip: dbSkip }, async () => {
  // The public host name is this listener's own address, so the audience the machine signs for is the one configured.
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    const control = await controlOnItsOwnAddress(pool);
    const machine = new FakeMachine();
    try {
      const base = control.address('service');
      const token = await newToken(pool);
      const r = await post(base, machine.enrollBody({ baseUrl: base, token, name: 'PC-01' }));
      assert.equal(r.status, 200);
      machine.machineId = r.json.machineId;
      const welcome = await machine.connect(base);
      assert.deepEqual([welcome.machineId, welcome.name, welcome.pool], [r.json.machineId, 'PC-01', 'finance']);
    } finally {
      machine.close();
      await control.close(0);
    }
  });
});

test('a client key is looked up by its hash: id and scopes, nothing when unknown, revoked or expired', { skip: dbSkip }, async () => {
  await withDatabase(async (pool) => {
    await migrate(pool, { log: () => {} });
    /** A client key created an hour ago, revoked or expiring at the given SQL times (null: never). */
    const add = async (revokedAt = 'NULL', expiresAt = 'NULL') => {
      const { secret, hash } = issueSecret('clientKey');
      const { rows } = await pool.query(
        `INSERT INTO client_keys (hash, name, pools, queues, created_by, created_at, revoked_at, expires_at)
         VALUES ($1, 'n8n', ARRAY['Finance'], ARRAY['invoices'], 'test', now() - interval '1 hour', ${revokedAt}, ${expiresAt}) RETURNING id, value_id, expires_at`,
        [hash],
      );
      return { secret, id: rows[0].id, valueId: rows[0].value_id, expiresAt: rows[0].expires_at };
    };
    const good = await add('NULL', "now() + interval '1 hour'");
    assert.deepEqual(await lookupClientKey(pool, good.secret), {
      id: good.id, name: 'n8n', pools: ['Finance'], queues: ['invoices'], audit: false, readOnly: false, valueId: good.valueId, expiresAt: good.expiresAt.toISOString(),
    });
    const revoked = await add('now()');
    const expired = await add('NULL', "now() - interval '1 second'");
    for (const key of [revoked.secret, expired.secret, issueSecret('clientKey').secret]) assert.equal(await lookupClientKey(pool, key), undefined);
  });
});
